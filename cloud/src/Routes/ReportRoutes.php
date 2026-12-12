<?php
declare(strict_types=1);

namespace Nyza\Routes;

use Nyza\CompanyContext;
use Nyza\Database;
use Nyza\Json;
use Nyza\Middleware\AuthMiddleware;
use Psr\Http\Message\ResponseInterface as Response;
use Psr\Http\Message\ServerRequestInterface as Request;
use Slim\App;
use Slim\Routing\RouteCollectorProxy;

/**
 * Auswertung & Statistik for a year: EÜR profit (always cash-basis — paid
 * invoices/expenses, Zufluss-Abfluss-Prinzip), open/overdue receivables,
 * recurring MRR/ARR, per-customer revenue, monthly breakdown, plus a German
 * CSV export. The USt-Zahllast (collected VAT minus deductible Vorsteuer)
 * follows the company's VAT method instead (CompanyContext::ustMethod):
 * Soll — recognised at Rechnungs-/Leistungsdatum, whether paid or not — or
 * Ist — same cash-basis as the EÜR figures.
 */
final class ReportRoutes
{
    public static function mount(App $app): void
    {
        $app->group('/api/reports', function (RouteCollectorProxy $g) {
            $g->get('',       [self::class, 'report']);
            $g->get('/datev', [self::class, 'datev']);
            $g->get('/uva-xml', [self::class, 'uvaXml']);
        })->add(new AuthMiddleware());
    }

    public static function report(Request $req, Response $res): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $uid = CompanyContext::active($req, $uid); // scope all queries by active company
        [$year, $month, $quarter, $from, $to, $label] = self::rangeFor($req);
        $pdo = Database::pdo();
        $ustMethod = CompanyContext::ustMethod($uid);

        // EÜR profit is always cash-basis (Zufluss-Abfluss-Prinzip): paid invoices/expenses.
        $inc = self::row($pdo, 'SELECT COALESCE(SUM(net),0) net, COALESCE(SUM(tax),0) tax, COALESCE(SUM(gross),0) gross, COUNT(*) cnt '
            . "FROM documents WHERE company_id=? AND type='invoice' AND status <> 'draft' AND paid_at IS NOT NULL AND DATE(paid_at) BETWEEN ? AND ?", [$uid, $from, $to]);
        // Expenses/Vorsteuer stay cash-basis regardless of ust_method (matches how these
        // are actually booked in practice — receipt date and payment date coincide for
        // the vast majority of day-to-day expenses).
        $exp = self::row($pdo, 'SELECT COALESCE(SUM(net),0) net, COALESCE(SUM(CASE WHEN deductible=1 THEN tax ELSE 0 END),0) vst, COALESCE(SUM(gross),0) gross, COUNT(*) cnt '
            . 'FROM expenses WHERE company_id=? AND paid_at IS NOT NULL AND DATE(paid_at) BETWEEN ? AND ?', [$uid, $from, $to]);

        $incomeNet = (float)$inc['net']; $incomeTax = (float)$inc['tax'];
        $expenseNet = (float)$exp['net']; $vst = (float)$exp['vst'];

        // Umsatzsteuer (UVA) income side follows the company's VAT method. Soll:
        // every invoice counts once issued (Leistungsdatum, falling back to
        // Rechnungsdatum) whether or not it's been paid yet. Ist: same as EÜR above.
        if ($ustMethod === 'soll') {
            $incUst = self::row($pdo, 'SELECT COALESCE(SUM(net),0) net, COALESCE(SUM(tax),0) tax, COALESCE(SUM(gross),0) gross, COUNT(*) cnt '
                . "FROM documents WHERE company_id=? AND type='invoice' AND status <> 'draft' AND COALESCE(delivery_date, doc_date) BETWEEN ? AND ?", [$uid, $from, $to]);
        } else {
            $incUst = $inc;
        }
        $incomeUstNet = (float)$incUst['net']; $incomeUstTax = (float)$incUst['tax'];

        // Open / overdue receivables (current state, not year-bound).
        $term = CompanyContext::paymentTermDays($uid);
        $open = self::row($pdo, "SELECT COALESCE(SUM(gross),0) total, COUNT(*) cnt FROM documents WHERE company_id=? AND type='invoice' AND status <> 'draft' AND paid_at IS NULL", [$uid]);
        $over = self::row($pdo, "SELECT COALESCE(SUM(gross),0) total, COUNT(*) cnt FROM documents WHERE company_id=? AND type='invoice' AND status <> 'draft' AND paid_at IS NULL AND doc_date IS NOT NULL AND DATE_ADD(doc_date, INTERVAL ? DAY) < CURDATE()", [$uid, $term]);

        // Recurring revenue (active subscriptions, normalised to monthly).
        $mrr = 0.0;
        $rs = $pdo->prepare('SELECT interval_unit, COALESCE(SUM(net_price),0) s, COUNT(*) c FROM subscriptions WHERE company_id=? AND active=1 GROUP BY interval_unit');
        $rs->execute([$uid]);
        $activeSubs = 0;
        foreach ($rs->fetchAll() as $r) {
            $activeSubs += (int)$r['c'];
            $div = ['monthly' => 1, 'quarterly' => 3, 'yearly' => 12][$r['interval_unit']] ?? 1;
            $mrr += (float)$r['s'] / $div;
        }
        $mrr = round($mrr, 2);

        // Revenue per customer (paid invoices in year).
        $bc = $pdo->prepare(
            'SELECT d.contact_id, c.name, COALESCE(SUM(d.net),0) net, COALESCE(SUM(d.gross),0) gross, COUNT(*) cnt '
            . 'FROM documents d LEFT JOIN contacts c ON c.id = d.contact_id '
            . "WHERE d.company_id=? AND d.type='invoice' AND d.status <> 'draft' AND d.paid_at IS NOT NULL AND DATE(d.paid_at) BETWEEN ? AND ? "
            . 'GROUP BY d.contact_id, c.name ORDER BY net DESC LIMIT 12'
        );
        $bc->execute([$uid, $from, $to]);
        $byCustomer = array_map(static fn($r) => [
            'name'  => $r['name'] ?: 'Ohne Kunde',
            'net'   => (float)$r['net'],
            'gross' => (float)$r['gross'],
            'count' => (int)$r['cnt'],
        ], $bc->fetchAll());

        // Monthly income/expense net (cash basis).
        $monthly = [];
        for ($m = 1; $m <= 12; $m++) $monthly[$m] = ['month' => $m, 'income_net' => 0.0, 'expense_net' => 0.0, 'profit' => 0.0];
        $mi = $pdo->prepare("SELECT MONTH(paid_at) m, COALESCE(SUM(net),0) s FROM documents WHERE company_id=? AND type='invoice' AND status <> 'draft' AND paid_at IS NOT NULL AND YEAR(paid_at)=? GROUP BY m");
        $mi->execute([$uid, $year]);
        foreach ($mi->fetchAll() as $r) { $monthly[(int)$r['m']]['income_net'] = (float)$r['s']; }
        $me = $pdo->prepare('SELECT MONTH(paid_at) m, COALESCE(SUM(net),0) s FROM expenses WHERE company_id=? AND paid_at IS NOT NULL AND YEAR(paid_at)=? GROUP BY m');
        $me->execute([$uid, $year]);
        foreach ($me->fetchAll() as $r) { $monthly[(int)$r['m']]['expense_net'] = (float)$r['s']; }
        foreach ($monthly as &$mm) { $mm['profit'] = round($mm['income_net'] - $mm['expense_net'], 2); }
        unset($mm);

        // VAT broken down per rate. Income from invoice items (items may mix
        // rates), dated per the UVA method above; expense Vorsteuer from the
        // expense rate (always cash-basis), split deductible/not.
        $incomeByRate = self::incomeByRate($pdo, $uid, $from, $to, $ustMethod);
        $incUstWhere = $ustMethod === 'soll'
            ? 'COALESCE(d.delivery_date, d.doc_date) BETWEEN ? AND ?'
            : 'd.paid_at IS NOT NULL AND DATE(d.paid_at) BETWEEN ? AND ?';

        $er = $pdo->prepare(
            'SELECT tax_rate rate, COALESCE(SUM(net),0) net, '
            . 'COALESCE(SUM(CASE WHEN deductible=1 THEN tax ELSE 0 END),0) vst, '
            . 'COALESCE(SUM(CASE WHEN deductible=0 THEN tax ELSE 0 END),0) tax_nondeduct, '
            . 'COALESCE(SUM(gross),0) gross '
            . 'FROM expenses WHERE company_id=? AND paid_at IS NOT NULL AND DATE(paid_at) BETWEEN ? AND ? '
            . 'GROUP BY tax_rate ORDER BY tax_rate DESC'
        );
        $er->execute([$uid, $from, $to]);
        $expenseByRate = array_map(static fn($r) => [
            'rate' => (float)$r['rate'], 'net' => round((float)$r['net'], 2),
            'vst' => round((float)$r['vst'], 2), 'tax_nondeduct' => round((float)$r['tax_nondeduct'], 2),
            'gross' => round((float)$r['gross'], 2),
        ], $er->fetchAll());

        // Individual bookings in the period (dated per the UVA method above), for line-by-line review.
        $ustDateExpr = $ustMethod === 'soll' ? 'COALESCE(d.delivery_date, d.doc_date)' : 'd.paid_at';
        $it = $pdo->prepare(
            "SELECT d.number, $ustDateExpr AS ust_date, d.paid_at, d.net, d.tax, d.gross, c.name AS contact_name, d.client_snapshot "
            . 'FROM documents d LEFT JOIN contacts c ON c.id=d.contact_id '
            . "WHERE d.company_id=? AND d.type='invoice' AND d.status <> 'draft' AND $incUstWhere "
            . "ORDER BY $ustDateExpr ASC, d.id ASC LIMIT 1000"
        );
        $it->execute([$uid, $from, $to]);
        $incomeTx = array_map(static function ($r) {
            $net = (float)$r['net']; $tax = (float)$r['tax'];
            $snap = json_decode((string)($r['client_snapshot'] ?? ''), true);
            return [
                'date' => substr((string)$r['ust_date'], 0, 10), 'ref' => $r['number'],
                'partner' => $r['contact_name'] ?: (is_array($snap) ? ($snap['name'] ?? '') : ''),
                'net' => round($net, 2), 'tax' => round($tax, 2), 'gross' => round((float)$r['gross'], 2),
                'rate' => $net > 0 ? (float)round($tax / $net * 100) : 0,
                'paid' => $r['paid_at'] !== null,
            ];
        }, $it->fetchAll());

        $et = $pdo->prepare(
            'SELECT e.paid_at, e.vendor, e.category, e.net, e.tax, e.tax_rate, e.gross, e.deductible, c.name AS contact_name '
            . 'FROM expenses e LEFT JOIN contacts c ON c.id=e.contact_id '
            . 'WHERE e.company_id=? AND e.paid_at IS NOT NULL AND DATE(e.paid_at) BETWEEN ? AND ? '
            . 'ORDER BY e.paid_at ASC, e.id ASC LIMIT 1000'
        );
        $et->execute([$uid, $from, $to]);
        $expenseTx = array_map(static function ($r) {
            $kz = self::kzForCategory((string)$r['category']);
            return [
                'date' => substr((string)$r['paid_at'], 0, 10),
                'ref' => $r['category'], 'partner' => $r['vendor'] ?: ($r['contact_name'] ?: ''),
                'net' => round((float)$r['net'], 2), 'tax' => round((float)$r['tax'], 2), 'gross' => round((float)$r['gross'], 2),
                'rate' => (float)$r['tax_rate'], 'deductible' => (int)$r['deductible'],
                'kz' => $kz['kz'], 'kz_label' => $kz['label'],
            ];
        }, $et->fetchAll());

        // E1a-Kennzahlen (Einkommensteuererklärung, jährliche EÜR-Beilage) — same
        // cash-basis expenses as above, grouped by Kennzahl instead of category.
        $expenseByKz = [];
        foreach ($expenseTx as $r) {
            $k = $r['kz'];
            if (!isset($expenseByKz[$k])) $expenseByKz[$k] = ['kz' => $k, 'label' => $r['kz_label'], 'net' => 0.0, 'gross' => 0.0, 'count' => 0];
            $expenseByKz[$k]['net'] += $r['net'];
            $expenseByKz[$k]['gross'] += $r['gross'];
            $expenseByKz[$k]['count']++;
        }
        ksort($expenseByKz);
        $expenseByKz = array_map(static fn($r) => ['kz' => $r['kz'], 'label' => $r['label'], 'net' => round($r['net'], 2), 'gross' => round($r['gross'], 2), 'count' => $r['count']], array_values($expenseByKz));

        return Json::ok($res, [
            'year'     => $year,
            'ust_method' => $ustMethod,
            // Cash-basis (paid_at) — feeds Gewinn/EÜR, always Zufluss-Abfluss-Prinzip.
            'income'   => ['net' => round($incomeNet, 2), 'tax' => round($incomeTax, 2), 'gross' => round((float)$inc['gross'], 2), 'count' => (int)$inc['cnt']],
            'expense'  => ['net' => round($expenseNet, 2), 'vst' => round($vst, 2), 'gross' => round((float)$exp['gross'], 2), 'count' => (int)$exp['cnt']],
            'profit'   => round($incomeNet - $expenseNet, 2),
            // UVA basis — Soll (Rechnungs-/Leistungsdatum) or Ist (Zahldatum) per company setting.
            'income_ust' => ['net' => round($incomeUstNet, 2), 'tax' => round($incomeUstTax, 2), 'gross' => round((float)$incUst['gross'], 2), 'count' => (int)$incUst['cnt']],
            'ust_zahllast' => round($incomeUstTax - $vst, 2),
            'open'     => ['total' => round((float)$open['total'], 2), 'count' => (int)$open['cnt']],
            'overdue'  => ['total' => round((float)$over['total'], 2), 'count' => (int)$over['cnt']],
            'recurring'=> ['mrr' => $mrr, 'arr' => round($mrr * 12, 2), 'active' => $activeSubs],
            'monthly'  => array_values($monthly),
            'by_customer' => $byCustomer,
            'income_by_rate' => $incomeByRate,
            'expense_by_rate' => $expenseByRate,
            'expense_by_kz' => $expenseByKz,
            'period'   => ['year' => $year, 'month' => $month, 'quarter' => $quarter, 'from' => $from, 'to' => $to, 'label' => $label],
            'income_tx' => $incomeTx,
            'expense_tx' => $expenseTx,
        ]);
    }

    public static function datev(Request $req, Response $res): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $uid = CompanyContext::active($req, $uid); // scope by active company
        [$year, $month, $quarter, $from, $to, $label] = self::rangeFor($req);
        $suffix = $month ? sprintf('%04d-%02d', $year, $month) : ($quarter ? $year . '-Q' . $quarter : (string)$year);
        $pdo = Database::pdo();

        $rows = [];
        $rows[] = ['Datum', 'Belegnummer', 'Bezeichnung', 'Partner', 'Kategorie', 'Netto', 'USt-Satz', 'USt', 'Brutto', 'Art', 'Bezahlt am'];

        $inv = $pdo->prepare('SELECT d.*, c.name AS contact_name FROM documents d LEFT JOIN contacts c ON c.id=d.contact_id '
            . "WHERE d.company_id=? AND d.type='invoice' AND d.status <> 'draft' AND d.doc_date BETWEEN ? AND ? ORDER BY d.doc_date ASC, d.id ASC");
        $inv->execute([$uid, $from, $to]);
        foreach ($inv->fetchAll() as $d) {
            $snap = json_decode((string)($d['client_snapshot'] ?? ''), true);
            $partner = $d['contact_name'] ?: (is_array($snap) ? ($snap['name'] ?? '') : '');
            $rate = self::dominantRate($d['net'], $d['tax']);
            $rows[] = [
                self::de($d['doc_date']), $d['number'], 'Rechnung', $partner, 'Erlöse',
                self::n($d['net']), $rate, self::n($d['tax']), self::n($d['gross']), 'Einnahme',
                $d['paid_at'] ? self::de(substr((string)$d['paid_at'], 0, 10)) : '',
            ];
        }

        $exp = $pdo->prepare('SELECT e.*, c.name AS contact_name FROM expenses e LEFT JOIN contacts c ON c.id=e.contact_id '
            . 'WHERE e.company_id=? AND e.exp_date BETWEEN ? AND ? ORDER BY e.exp_date ASC, e.id ASC');
        $exp->execute([$uid, $from, $to]);
        foreach ($exp->fetchAll() as $e) {
            $partner = $e['vendor'] ?: ($e['contact_name'] ?: '');
            $rows[] = [
                self::de($e['exp_date']), (string)$e['id'], $e['description'] ?: 'Ausgabe', $partner, $e['category'],
                self::n($e['net']), self::n($e['tax_rate']), self::n($e['tax']), self::n($e['gross']),
                $e['deductible'] ? 'Ausgabe' : 'Ausgabe (o. VSt)',
                $e['paid_at'] ? self::de(substr((string)$e['paid_at'], 0, 10)) : '',
            ];
        }

        $csv = "\xEF\xBB\xBF"; // UTF-8 BOM for Excel
        foreach ($rows as $r) {
            $csv .= implode(';', array_map(static fn($c) => '"' . str_replace('"', '""', (string)$c) . '"', $r)) . "\r\n";
        }

        $download = !empty($req->getQueryParams()['download']);
        while (ob_get_level() > 0) { @ob_end_clean(); }
        header('Content-Type: text/csv; charset=utf-8');
        header('Content-Disposition: ' . ($download ? 'attachment' : 'inline') . '; filename="datev-' . $suffix . '.csv"');
        header('Content-Length: ' . strlen($csv));
        header('Cache-Control: private, max-age=0, must-revalidate');
        echo $csv;
        exit;
    }

    // ───── helpers ───────────────────────────────────────────────────────────
    private static function year(Request $req): int
    {
        $y = (int)($req->getQueryParams()['year'] ?? 0);
        return ($y >= 2000 && $y <= 2100) ? $y : (int)date('Y');
    }

    /** [year, month(0=none), quarter(0=none), from, to, label] from query. */
    /** Invoice items per VAT rate in the period, dated per the UVA method (Soll: Leistungs-/Rechnungsdatum, Ist: Zahldatum). */
    private static function incomeByRate(\PDO $pdo, int $cid, string $from, string $to, string $ustMethod): array
    {
        $where = $ustMethod === 'soll'
            ? 'COALESCE(d.delivery_date, d.doc_date) BETWEEN ? AND ?'
            : 'd.paid_at IS NOT NULL AND DATE(d.paid_at) BETWEEN ? AND ?';
        $ir = $pdo->prepare(
            'SELECT i.tax_rate rate, COALESCE(SUM(ROUND(i.quantity*i.unit_price_net,2)),0) net, '
            . 'COALESCE(SUM(ROUND(ROUND(i.quantity*i.unit_price_net,2)*i.tax_rate/100,2)),0) tax, '
            . 'COUNT(DISTINCT d.id) cnt '
            . 'FROM document_items i JOIN documents d ON d.id=i.document_id '
            . "WHERE d.company_id=? AND d.type='invoice' AND d.status <> 'draft' AND $where "
            . 'GROUP BY i.tax_rate ORDER BY i.tax_rate DESC'
        );
        $ir->execute([$cid, $from, $to]);
        return array_map(static fn($r) => [
            'rate' => (float)$r['rate'], 'net' => round((float)$r['net'], 2), 'tax' => round((float)$r['tax'], 2),
            'gross' => round((float)$r['net'] + (float)$r['tax'], 2), 'count' => (int)$r['cnt'],
        ], $ir->fetchAll());
    }

    /**
     * The UVA as an XML file for FinanzOnline (U30, schema "ab 07/2026"): Erklärungen → Datenstrom → Upload.
     * Taxable revenue at 20/13/10 % (KZ 022/006/029, together KZ 000) and the deductible input tax (KZ 060).
     * 0 % items (reverse charge abroad) stay out; the response header X-Uva-Hinweis says so.
     */
    public static function uvaXml(Request $req, Response $res): Response
    {
        $cid = CompanyContext::active($req, (int)$req->getAttribute('uid'));
        [$year, $month, $quarter, $from, $to] = self::rangeFor($req);
        if (!$month && !$quarter) return Json::err($res, 'Bitte einen Monat oder ein Quartal wählen', 422);
        $fastnr = preg_replace('/\D/', '', (string)(CompanyContext::profile($cid)['tax_number'] ?? ''));
        if (strlen($fastnr) !== 9) return Json::err($res, 'Im Firmenprofil fehlt die Steuernummer (Finanzamt + Steuernummer, 9 Ziffern, z. B. 12 345/6789)', 422, 'no_tax_number');
        $pdo = Database::pdo();
        $rates = self::incomeByRate($pdo, $cid, $from, $to, CompanyContext::ustMethod($cid));
        $kzBase = [20 => 'KZ022', 13 => 'KZ006', 10 => 'KZ029'];
        $bases = []; $other = 0.0;
        foreach ($rates as $r) {
            $k = $kzBase[(int)round($r['rate'])] ?? null;
            if ($k && abs($r['rate'] - round($r['rate'])) < 0.001) $bases[$k] = ($bases[$k] ?? 0) + $r['net'];
            else $other += $r['net'];
        }
        $vst = (float)self::row($pdo, 'SELECT COALESCE(SUM(CASE WHEN deductible=1 THEN tax ELSE 0 END),0) vst FROM expenses WHERE company_id=? AND paid_at IS NOT NULL AND DATE(paid_at) BETWEEN ? AND ?', [$cid, $from, $to])['vst'];
        $n = static fn(float $v): string => number_format($v, 2, '.', '');
        $kz = static fn(string $k, float $v): string => $v >= 0.005 ? "<$k type=\"kz\">" . number_format($v, 2, '.', '') . "</$k>" : ''; // "kz" values must be > 0: zero amounts are left out
        $versteuert = $kz('KZ022', $bases['KZ022'] ?? 0) . $kz('KZ029', $bases['KZ029'] ?? 0) . $kz('KZ006', $bases['KZ006'] ?? 0);
        $zr = substr($from, 0, 7);
        $xml = '<?xml version="1.0" encoding="iso-8859-1"?>' . "\n"
            . '<ERKLAERUNGS_UEBERMITTLUNG><INFO_DATEN>'
            . '<ART_IDENTIFIKATIONSBEGRIFF>FASTNR</ART_IDENTIFIKATIONSBEGRIFF><IDENTIFIKATIONSBEGRIFF>' . $fastnr . '</IDENTIFIKATIONSBEGRIFF>'
            . '<PAKET_NR>' . (time() % 999999998 + 1) . '</PAKET_NR>'
            . '<DATUM_ERSTELLUNG type="datum">' . date('Y-m-d') . '</DATUM_ERSTELLUNG><UHRZEIT_ERSTELLUNG type="uhrzeit">' . date('H:i:s') . '</UHRZEIT_ERSTELLUNG>'
            . '<ANZAHL_ERKLAERUNGEN>1</ANZAHL_ERKLAERUNGEN></INFO_DATEN>'
            . '<ERKLAERUNG art="U30"><SATZNR>1</SATZNR><ALLGEMEINE_DATEN><ANBRINGEN>U30</ANBRINGEN>'
            . '<ZRVON type="jahrmonat">' . $zr . '</ZRVON><ZRBIS type="jahrmonat">' . substr($to, 0, 7) . '</ZRBIS><FASTNR>' . $fastnr . '</FASTNR></ALLGEMEINE_DATEN>'
            . '<LIEFERUNGEN_LEISTUNGEN_EIGENVERBRAUCH><KZ000 type="kz">' . $n(array_sum($bases)) . '</KZ000>'
            . ($versteuert !== '' ? '<VERSTEUERT>' . $versteuert . '</VERSTEUERT>' : '') . '</LIEFERUNGEN_LEISTUNGEN_EIGENVERBRAUCH>'
            . ($vst >= 0.005 ? '<VORSTEUER>' . $kz('KZ060', $vst) . '</VORSTEUER>' : '')
            . '</ERKLAERUNG></ERKLAERUNGS_UEBERMITTLUNG>' . "\n";
        $res->getBody()->write($xml);
        $name = 'U30_' . ($month ? $zr : $year . '-Q' . $quarter) . '.xml';
        return $res->withHeader('Content-Type', 'application/xml; charset=iso-8859-1')
            ->withHeader('Content-Disposition', 'attachment; filename="' . $name . '"')
            ->withHeader('X-Uva-Hinweis', $other >= 0.005 ? rawurlencode(number_format($other, 2, ',', '.') . ' € mit 0 % bzw. anderem Satz sind nicht enthalten (z. B. Reverse Charge ins Ausland) — bei Bedarf in FinanzOnline ergänzen.') : '');
    }

    private static function rangeFor(Request $req): array
    {
        $year = self::year($req);
        $qp = $req->getQueryParams();
        $month = (int)($qp['month'] ?? 0);
        $quarter = (int)($qp['quarter'] ?? 0);
        $names = ['', 'Jänner', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];
        if ($month >= 1 && $month <= 12) {
            $from = sprintf('%04d-%02d-01', $year, $month);
            $to = date('Y-m-t', strtotime($from));
            return [$year, $month, 0, $from, $to, $names[$month] . ' ' . $year];
        }
        if ($quarter >= 1 && $quarter <= 4) {
            $sm = ($quarter - 1) * 3 + 1;
            $from = sprintf('%04d-%02d-01', $year, $sm);
            $to = date('Y-m-t', strtotime(sprintf('%04d-%02d-01', $year, $sm + 2)));
            return [$year, 0, $quarter, $from, $to, 'Q' . $quarter . ' ' . $year];
        }
        return [$year, 0, 0, "$year-01-01", "$year-12-31", (string)$year];
    }

    private static function row(\PDO $pdo, string $sql, array $params): array
    {
        $s = $pdo->prepare($sql);
        $s->execute($params);
        return $s->fetch() ?: [];
    }

    /** Approximate the headline VAT rate from net + tax (for the export column). */
    private static function dominantRate($net, $tax): string
    {
        $net = (float)$net; $tax = (float)$tax;
        if ($net <= 0) return '0';
        $r = round($tax / $net * 100);
        return (string)(int)$r;
    }

    private static function n($v): string { return number_format((float)$v, 2, ',', ''); }

    /**
     * Best-effort mapping of a free-text expense category to its E1a Kennzahl
     * (Beilage zur Einkommensteuererklärung, jährliche EÜR). Numbers/labels are
     * as confirmed by the user against their current form — NOT independently
     * verified against the official BMF form for every possible category, so
     * this stays a transcription aid, same spirit as the UVA-Vorschau.
     * Order matters: more specific keywords are checked before generic ones
     * (e.g. "Software-Miete" must hit 9210, not the generic "miet" → 9200).
     */
    private static function kzForCategory(string $category): array
    {
        $c = mb_strtolower($category);
        $rules = [
            [9225, 'Versicherungen', ['versicherung', 'haftpflicht']],
            [9235, 'Rechts-, Prüfungs- und Beratungsaufwand', ['beratung', 'steuerberat', 'rechtsanwalt', 'buchhalt', 'prüfung']],
            [9245, 'Aus- und Fortbildung', ['fortbildung', 'schulung', 'weiterbildung', 'kurs']],
            [9160, 'Reise- und Fahrtspesen', ['reise', 'kfz', 'fahrt', 'kilometer', 'diät']],
            [9230, 'Werbeaufwand', ['werb', 'marketing', 'repräsentat', 'inserat']],
            [9250, 'Zinsen und ähnliche Aufwendungen', ['zins', 'bankspes', 'kontoführ', 'bank']],
            [9210, 'Büroaufwand', ['büro', 'buero', 'telefon', 'internet', 'software', 'lizenz', 'hosting', 'domain', 'cloud', 'mobil']],
            [9200, 'Miet- und Pachtaufwand', ['miet', 'pacht', 'raumkosten']],
        ];
        foreach ($rules as [$kz, $label, $keywords]) {
            foreach ($keywords as $kw) {
                if (str_contains($c, $kw)) return ['kz' => $kz, 'label' => $label];
            }
        }
        return ['kz' => 9290, 'label' => 'Übrige Betriebsausgaben'];
    }

    private static function de(?string $ymd): string
    {
        if (!$ymd) return '';
        $d = \DateTime::createFromFormat('Y-m-d', substr($ymd, 0, 10));
        return $d ? $d->format('d.m.Y') : (string)$ymd;
    }
}

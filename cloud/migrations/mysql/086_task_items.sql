-- Tasks, Roadmap and Listen become one app: a task has sub-items (a checklist), so a roadmap step is a
-- task with a date and sub-tasks and a list is a task with items. Tasks can repeat.
-- The old roadmap_* and checklist* tables stay untouched as a backup; their rows are copied over once.
ALTER TABLE tasks CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE tasks ADD COLUMN repeat_rule VARCHAR(10) NULL DEFAULT NULL;
ALTER TABLE tasks ADD COLUMN legacy_ref VARCHAR(24) NULL DEFAULT NULL;

CREATE TABLE IF NOT EXISTS task_items (
    id         BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    task_id    BIGINT UNSIGNED NOT NULL,
    text       TEXT            NOT NULL,
    done       TINYINT(1)      NOT NULL DEFAULT 0,
    sort_order INT             NOT NULL DEFAULT 0,
    KEY ix_task_items_task (task_id),
    CONSTRAINT fk_task_items_task FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Roadmap steps → tasks (done steps arrive done; the labels go into the note).
INSERT INTO tasks (user_id, workspace_id, title, notes, due_date, done_at, archived_at, created_at, legacy_ref)
SELECT s.user_id, u.workspace_id, LEFT(s.title, 500),
       NULLIF(CONCAT_WS('\n\n', NULLIF(s.description, ''), IF(COALESCE(s.labels, '') = '', NULL, CONCAT('Labels: ', s.labels))), ''),
       s.date, IF(s.completed = 1, COALESCE(s.completed_at, NOW()), NULL), IF(s.completed = 1, NOW(), NULL), s.created_at, CONCAT('roadmap:', s.id)
FROM roadmap_steps s JOIN users u ON u.id = s.user_id;

INSERT INTO task_items (task_id, text, done, sort_order)
SELECT t.id, rt.title, rt.completed, rt.sort_order
FROM roadmap_tasks rt JOIN tasks t ON t.legacy_ref = CONCAT('roadmap:', rt.step_id);

-- Lists → tasks with their items, owned by whoever made the list (else the group's first user).
INSERT INTO tasks (user_id, workspace_id, title, notes, created_at, legacy_ref)
SELECT COALESCE(cu.id, (SELECT MIN(id) FROM users WHERE workspace_id = c.workspace_id)), c.workspace_id, LEFT(c.name, 500), NULLIF(c.note, ''), c.created_at, CONCAT('list:', c.id)
FROM checklists c LEFT JOIN users cu ON cu.id = c.created_by
WHERE COALESCE(cu.id, (SELECT MIN(id) FROM users WHERE workspace_id = c.workspace_id)) IS NOT NULL;

INSERT INTO task_items (task_id, text, done, sort_order)
SELECT t.id, ci.text, ci.done, ci.sort_order
FROM checklist_items ci JOIN tasks t ON t.legacy_ref = CONCAT('list:', ci.list_id);

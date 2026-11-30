-- name: GetUser
SELECT id, email FROM users WHERE id = $1;

-- name: TouchUser
UPDATE users SET updated_at = now() WHERE id = $1;

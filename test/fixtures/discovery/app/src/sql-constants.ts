export const ACTIVE_USERS = `
  SELECT u.id, u.email
    FROM users AS u
   WHERE u.deleted_at IS NULL
   ORDER BY u.id`;

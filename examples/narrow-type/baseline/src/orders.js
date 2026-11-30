const { pool } = require("./db");

exports.recentOrders = (customerId) =>
  pool.query(
    `SELECT o.id, o.total_cents, c.full_name
       FROM orders o
       JOIN customers c ON c.id = o.customer_id
      WHERE c.id = $1
      ORDER BY o.placed_at DESC`,
    [customerId],
  );

exports.bigSpenders = () =>
  pool.query("SELECT customer_id, sum(total_cents) AS spent FROM orders GROUP BY customer_id HAVING sum(total_cents) > $1", [10000]);

import { Client } from 'pg';

// Connection string comes from the environment; never hard-code credentials.
const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error('Set DATABASE_URL to run this role check.');
  process.exit(1);
} 

const client = new Client({ connectionString });
await client.connect();

const roles = await client.query('SELECT rolname, rolbypassrls FROM pg_roles WHERE rolname LIKE $1 ORDER BY rolname', ['step%']);
console.log(JSON.stringify(roles.rows));

const current = await client.query('SELECT current_user AS user, (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user) AS bypassrls');
console.log(JSON.stringify(current.rows[0]));

await client.end();

import { Client } from 'pg';
const client = new Client({ connectionString: process.env.DATABASE_URL});
client.connect();

async function main() {
  // Check role properties
  const role = await client.query(`
    SELECT rolname, rolcanlogin, rolsuper, rolsuper 
    FROM pg_roles 
    WHERE rolname = 'step07_dedicated_connector'
  `);
  console.log('Role:', role.rows[0]);
  
  // Check if we can set the role
  try {
    await client.query("SET LOCAL role step07_dedicated_connector");
    console.log('SET LOCAL role succeeded');
  } catch (e) {
    console.log('SET LOCAL role failed:', e.message);
  }
  
  // Check privileges
  const privs = await client.query(`
    SELECT has_table_privilege('step07_dedicated_connector', 'sales_reports', 'DELETE') AS can_delete,
           has_table_privilege('step07_dedicated_connector', 'sales_reports', 'INSERT') AS can_insert,
           has_table_privilege('step07_dedicated_connector', 'sales_reports', 'UPDATE') AS can_update
  `);
  console.log('Privileges:', JSON.stringify(privs.rows[0]));
  
  // Check RLS
  const rls = await client.query("SELECT relname, forcesecurity FROM pg_class WHERE relname = 'sales_reports'");
  console.log('RLS forcesecurity:', rls.rows[0] ? rls.rows[0].forcesecurity : 'N/A');
  
  await client.end();
}

main().catch(e => console.error('Fatal:', e));
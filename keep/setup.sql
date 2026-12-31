-- Where the services of UNIX keep a second copy of their books. Run it once, by hand,
-- in the SQL editor of the project.
--
-- Put a long random password of letters and digits in place of CHANGE_ME first. It
-- belongs in the DATABASE_URL of the services and nowhere else. Through Supabase's pooler
-- the user is called unix_keep.<project ref>, and the address is the one for transaction
-- mode, port 6543.

-- It owns the schemas below and gets nothing anywhere else.
create role unix_keep login noinherit password 'CHANGE_ME' connection limit 12;

-- A service that vanished in the middle of a delivery does not stand in the way of the next one.
alter role unix_keep set idle_in_transaction_session_timeout = '60s';
alter role unix_keep set statement_timeout = '60s';

-- Only a member may make schemas for another role.
grant unix_keep to postgres;
create schema unix_perps authorization unix_keep;
create schema unix_season authorization unix_keep;
create schema unix_courier authorization unix_keep;
create schema unix_indexer authorization unix_keep;

-- The roles of the public API stay outside. The tables have row level security on and no
-- policy on top of that, so nothing could be read even if one of these schemas was exposed.
revoke all on schema unix_perps, unix_season, unix_courier, unix_indexer from public, anon, authenticated;

-- Left as it is: like every role, unix_keep may see the names in the schema public and call
-- its functions, because Postgres lets everybody. The tables there stay closed to it.

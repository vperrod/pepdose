-- Server clock for sync: clients anchor LWW comparisons to it, so a device with a
-- wrong clock cannot outrank newer edits from other devices.

create or replace function server_now() returns timestamptz
language sql stable as $$ select now() $$;

grant execute on function server_now() to authenticated;

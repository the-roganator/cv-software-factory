-- The dependency sense sends nothing to triage: the app's moves are made by its scan and opened by the factory's App,
-- as the factory's are. Its role loses the inbox's insert that 0051 gave it.
drop policy inbox_patching_sends on inbox;
revoke insert on inbox from factory_patching;

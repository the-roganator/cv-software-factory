-- The admin service, and Martin's command line, read which work items the line has taken: a work item leaves Just one
-- only before the line takes it, as once taken it is carried to its end. The column alone, as `factory_admin` and
-- `factory_operator` in `policy/store-grants.ts` have it, which the grants test holds them to: not when, nor where
-- each stands.

grant select (work_item) on line to factory_admin, factory_operator;

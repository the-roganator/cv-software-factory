-- The record of a Claude Code session's pull request for a work item (`session.changed`) is the line's alone. It
-- carries a link Martin's sheet draws for him to follow, so a worker that untrusted input had turned must not be able
-- to put one there. `LINE_ONLY_TYPES` in the events package, which the store's tests hold this to.
create or replace function line_only_event(type text) returns boolean language sql immutable parallel safe as $$
  select type in ('canary.stepped', 'canary.measuring', 'release.promoted', 'release.rolled-back', 'release.aborted',
                  'release.errored', 'issue.opened', 'session.changed')
$$;

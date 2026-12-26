create table if not exists workspaces (
  id           text primary key,
  name         text not null,
  -- The newest sync id. Every write locks this row first, which is what makes sync ids
  -- become visible in order. See "The gap" in docs/GUIDE.md.
  last_sync_id bigint not null default 0,
  -- Log entries up to and including this id have been thrown away.
  trimmed_to   bigint not null default 0
);

create table if not exists users (
  id           text primary key,
  workspace_id text not null references workspaces(id) on delete cascade,
  grp          text not null default 'ws',
  name         text not null,
  hue          int  not null
);

create table if not exists teams (
  id           text primary key,
  workspace_id text not null references workspaces(id) on delete cascade,
  grp          text not null,
  key          text not null,
  name         text not null,
  private      boolean not null,
  next_number  int not null default 1,
  unique (workspace_id, key)
);

create table if not exists members (
  id           text primary key,
  workspace_id text not null references workspaces(id) on delete cascade,
  grp          text not null,
  team_id      text not null references teams(id) on delete cascade,
  user_id      text not null references users(id) on delete cascade,
  unique (team_id, user_id)
);

create table if not exists issues (
  id           text primary key,
  workspace_id text not null references workspaces(id) on delete cascade,
  grp          text not null,
  team_id      text not null references teams(id) on delete cascade,
  number       int  not null,
  title        text not null,
  description  jsonb not null default '[]',
  status       text not null,
  priority     text not null,
  assignee_id  text references users(id),
  rank         text not null,
  created_by   text not null references users(id),
  created_at   timestamptz not null,
  updated_at   timestamptz not null,
  unique (team_id, number)
);

create table if not exists comments (
  id           text primary key,
  workspace_id text not null references workspaces(id) on delete cascade,
  grp          text not null,
  issue_id     text not null references issues(id) on delete cascade,
  body         text not null,
  author_id    text not null references users(id),
  created_at   timestamptz not null
);

create index if not exists issues_by_group   on issues   (workspace_id, grp);
create index if not exists comments_by_group on comments (workspace_id, grp);
create index if not exists comments_by_issue on comments (issue_id);

-- One browser profile signed in as one user.
create table if not exists clients (
  id               text primary key,
  workspace_id     text not null references workspaces(id) on delete cascade,
  user_id          text not null references users(id) on delete cascade,
  -- Everything up to here has been applied once. A resend of it is ignored.
  last_mutation_id bigint not null default 0
);

create table if not exists sync_log (
  workspace_id text   not null references workspaces(id) on delete cascade,
  sync_id      bigint not null,
  seq          int    not null,
  grp          text   not null,
  action       text   not null,   -- I insert, U update, D delete, X nothing changed or refused
  model        text,
  row_id       text,
  data         jsonb,
  client_id    text,
  mutation_id  bigint,
  primary key (workspace_id, sync_id, seq)
);

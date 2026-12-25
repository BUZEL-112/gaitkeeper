-- Two group roles. They cannot log in; the operator creates logins and puts them in a group (see README).
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'agentdet_ingest') THEN CREATE ROLE agentdet_ingest NOLOGIN; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'agentdet_admin')  THEN CREATE ROLE agentdet_admin  NOLOGIN; END IF;
END $$;

-- Everything lives in the schema "agentdet", which the migration runner creates. "public" is left alone, because hosts such as
-- Supabase can publish it through a web API. Names are always written in full, so no search_path setting is needed.
CREATE TYPE agentdet.event_kind AS ENUM ('move','down','up','click','scroll','scrollend','keydown','keyup','input','change','paste',
  'touchstart','touchmove','touchend','touchcancel','visible','hidden','view');
CREATE TYPE agentdet.element_kind AS ENUM ('page','button','link','text_input','textarea','select','checkbox','radio','editable','other');
CREATE TYPE agentdet.pointer_kind AS ENUM ('mouse','pen');
CREATE TYPE agentdet.scroll_target AS ENUM ('window','element');
CREATE TYPE agentdet.key_class AS ENUM ('delete','other');
CREATE TYPE agentdet.input_kind AS ENUM ('insertText','insertCompositionText','insertReplacementText','insertLineBreak','insertParagraph',
  'insertFromPaste','insertFromDrop','deleteContentBackward','deleteContentForward','deleteWordBackward','deleteWordForward',
  'deleteByCut','historyUndo','historyRedo','none','other');
CREATE TYPE agentdet.cap_state AS ENUM ('none','move','all');

CREATE TABLE agentdet.sites (
  id                 integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  public_key         text NOT NULL UNIQUE CHECK (public_key ~ '^pk_[a-z0-9]{24}$'),
  name               text NOT NULL,
  allowed_origins    text[] NOT NULL,
  sample_rate        real NOT NULL DEFAULT 1 CHECK (sample_rate BETWEEN 0 AND 1),
  routing            text NOT NULL DEFAULT 'path' CHECK (routing IN ('path','hash')),
  routes             text[] NOT NULL,
  excluded_selectors text[] NOT NULL DEFAULT '{}',
  retention_days     integer NOT NULL DEFAULT 90 CHECK (retention_days BETWEEN 1 AND 3650),
  enabled            boolean NOT NULL DEFAULT true,
  created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE agentdet.sessions (
  id            uuid PRIMARY KEY,
  site_id       integer NOT NULL REFERENCES agentdet.sites (id),
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (site_id, id)
);
CREATE INDEX sessions_retention ON agentdet.sessions (site_id, first_seen_at);

-- One row per accepted request. (session, page, seq) makes a retried batch a no-op; a missing seq is a lost batch.
CREATE TABLE agentdet.batches (
  session_id     uuid NOT NULL,
  page_id        uuid NOT NULL,
  seq            integer NOT NULL CHECK (seq >= 0),
  site_id        integer NOT NULL,
  page_offset_ms double precision NOT NULL,
  cap            agentdet.cap_state NOT NULL,
  dropped        integer NOT NULL CHECK (dropped >= 0),
  received_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, page_id, seq),
  FOREIGN KEY (site_id, session_id) REFERENCES agentdet.sessions (site_id, id) ON DELETE CASCADE
);

-- NULL means "not applicable or not known". Never -1.
CREATE TABLE agentdet.events (
  session_id   uuid NOT NULL,
  page_id      uuid NOT NULL,
  seq          integer NOT NULL,
  i            smallint NOT NULL,
  kind         agentdet.event_kind NOT NULL,
  t_page_ms    double precision NOT NULL,
  t_session_ms double precision NOT NULL,
  window_5s    integer NOT NULL GENERATED ALWAYS AS (floor(t_session_ms / 5000)::integer) STORED,
  trusted      boolean,
  element      agentdet.element_kind NOT NULL,
  x            real,
  y            real,
  pointer      agentdet.pointer_kind,
  button       smallint,
  scroll_on    agentdet.scroll_target,
  fallback     boolean,
  key_class    agentdet.key_class,
  key_repeat   boolean,
  press_no     integer,
  input_type   agentdet.input_kind,
  touch_count  smallint,
  touch_rx     real,
  touch_ry     real,
  touch_force  real,
  route        text,
  PRIMARY KEY (session_id, page_id, seq, i),
  FOREIGN KEY (session_id, page_id, seq) REFERENCES agentdet.batches (session_id, page_id, seq) ON DELETE CASCADE,
  CHECK ((kind = 'view') = (route IS NOT NULL))
);

-- Labels. Kept away from the event tables; the ingest role cannot read them.
CREATE TABLE agentdet.runs (
  id               integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  site_id          integer NOT NULL REFERENCES agentdet.sites (id),
  code_hash        bytea NOT NULL UNIQUE CHECK (length(code_hash) = 32),
  visitor          text NOT NULL CHECK (visitor IN ('human','agent')),
  agent_name       text CHECK (agent_name ~ '^[a-z0-9][a-z0-9._-]{0,39}$'),
  task             text NOT NULL CHECK (task ~ '^[a-z0-9][a-z0-9._-]{0,39}$'),
  participant_code text CHECK (participant_code ~ '^P[0-9]{3,6}$'),
  created_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz NOT NULL,
  CHECK ((visitor = 'agent') = (agent_name IS NOT NULL)),
  CHECK (visitor = 'human' OR participant_code IS NULL)
);

-- run_id is UNIQUE: a code labels one session only.
CREATE TABLE agentdet.session_runs (
  session_id uuid PRIMARY KEY REFERENCES agentdet.sessions (id) ON DELETE CASCADE,
  run_id     integer NOT NULL UNIQUE REFERENCES agentdet.runs (id) ON DELETE CASCADE,
  claimed_at timestamptz NOT NULL DEFAULT now()
);

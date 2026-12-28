/**
 * Bot Mode operations ACP does not carry, run through Hermes' own gateway client.
 *
 * Hermes Bot Mode (Hermes Desktop's agents) gives each bot ONE forever-chat: the session titled exactly "Bot Chat" on
 * the bot's profile, born hidden so the agent row is its only door. Hermes core protects that pair (a hidden "Bot Chat"
 * cannot be renamed, and archiving retires it), and gives it the Bot Mode protocol. ACP can open such a session by id,
 * but cannot look one up by title, create one hidden, or list the profile's stored sessions. The gateway's JSON-RPC,
 * which Desktop uses, can. Rather than re-implement its handshake, Obssistant runs a short script with Hermes' own
 * Python and client (`hermes --run-module code`, fed on stdin), against the profile's home.
 *
 * The script follows Desktop's canonical-chat contract (apps/desktop/src/plugins/hermes-bots/canonical-chat.ts):
 * resolve by title every time; adopt an existing row, never fork it; create it titled and hidden, following the
 * profile's config.
 */

export const BOT_CHAT_SESSION_TITLE = 'Bot Chat';
const RESULT_MARKER = '@@OBSSISTANT@@';
export const BRIDGE_REQUEST_ENV = 'OBSSISTANT_BRIDGE_REQUEST';

export type HermesBridgeRequest =
  | { readonly op: 'ensure-bot-chat'; readonly cwd?: string }
  | { readonly op: 'read-sessions'; readonly known: readonly string[]; readonly limit?: number }
  | { readonly op: 'model-state' }
  | { readonly op: 'set-model'; readonly provider: string; readonly model: string }
  | { readonly op: 'read-config' }
  | { readonly op: 'set-config'; readonly key: HermesSettableConfigKey; readonly value: boolean | number | string | null }
  | { readonly op: 'mutate'; readonly changes: readonly HermesSessionMutation[] }
  /** Every profile under this (default) home, as Hermes Desktop's roster shows them. */
  | { readonly op: 'profiles' }
  | { readonly op: 'avatar' };

/** A profile's Bot Mode look and place in Hermes Desktop's roster (`profile.yaml` → `ui_meta.hermes-bots`). */
export interface HermesProfileRow {
  readonly name: string;
  /** Empty when Hermes Desktop gave it none. */
  readonly title: string;
  readonly description: string;
  readonly hidden: boolean;
  readonly pinned: boolean;
  /** Changes whenever its picture does; null when it has none (a drawn shape). */
  readonly avatar_rev: string | null;
}

/** The profile's picture, base64; null when it has none. */
export interface HermesAvatar {
  readonly data: string | null;
}

/** A gateway `session.mutate` of a stored session: `rename`, `archive`, `sidebar` (pin) or `delete`. */
export interface HermesSessionMutation {
  readonly session_id: string;
  readonly operation: 'rename' | 'archive' | 'sidebar' | 'delete';
  readonly payload: Readonly<Record<string, string | boolean>>;
}

/** Per mutation: applied, already gone, or kept because it is the profile's Bot Chat. */
export type HermesMutationOutcome = 'done' | 'missing' | 'kept';

export interface HermesBotChatResult {
  /** The id ACP opens the Bot Chat by: its lineage root, which compaction keeps. */
  readonly session_id: string;
  readonly created: boolean;
}

/** The profile's model and the providers it can use, as Hermes' own model picker lists them. */
export interface HermesModelState {
  /** Empty when the profile has none set. */
  readonly model: string;
  readonly provider: string;
  /** Providers the profile is signed in to, plus its current one whether or not it is. */
  readonly providers: readonly {
    readonly slug: string;
    readonly name: string;
    readonly authenticated: boolean;
    readonly models: readonly string[];
  }[];
}

/**
 * The profile settings Obssistant shows on a Bot's page, as Hermes Desktop's agent settings do. Nothing else in the
 * profile's config can be changed through the bridge.
 */
export const HERMES_SETTABLE_CONFIG_KEYS = [
  'display.personality',
  'display.show_reasoning',
  'memory.memory_enabled',
  'memory.user_profile_enabled',
  'compression.enabled',
  'agent.max_turns',
  'terminal.cwd',
] as const;

export type HermesSettableConfigKey = typeof HERMES_SETTABLE_CONFIG_KEYS[number];

/** The profile's resolved settings (its own config over Hermes' defaults) and the personalities it can choose. */
export interface HermesConfigState {
  /** Empty when no personality is active. */
  readonly personality: string;
  readonly personalities: readonly { readonly name: string; readonly description: string }[];
  readonly show_reasoning: boolean;
  readonly memory_enabled: boolean;
  readonly user_profile_enabled: boolean;
  readonly compression_enabled: boolean;
  /** Null: Hermes' own limit. */
  readonly max_turns: number | null;
  /** Empty when the profile sets none. */
  readonly cwd: string;
}

/** A stored session other than the Bot Chat, as the profile's store holds it. Times are epoch seconds. */
export interface HermesStoredSession {
  readonly session_id: string;
  readonly title: string;
  readonly started_at: number;
  readonly last_active: number;
  readonly message_count: number;
  readonly archived: boolean;
  readonly pinned: boolean;
  /** Changes whenever the stored transcript does: an appended row or an in-place rewrite (compaction, rewind). */
  readonly revision: string;
}

export interface HermesSessionsSnapshot {
  /** The newest visible sessions, archived ones included, newest activity first. */
  readonly recent: readonly HermesStoredSession[];
  /**
   * Each asked-for session's current state, or null once the profile no longer has it. Null is only ever reported by
   * a store that holds this profile's Bot Chat, so a wrong or empty store can't read as "everything was deleted".
   */
  readonly known: Readonly<Record<string, HermesStoredSession | null>>;
}

// Python, kept free of backslashes and `${` so this template literal is the source verbatim.
const BRIDGE_SOURCE = `
import json, os

TITLE = "${BOT_CHAT_SESSION_TITLE}"

def _emit(payload):
    print("${RESULT_MARKER}" + json.dumps(payload), flush=True)

def _logical(row):
    return str(row.get("_lineage_root_id") or row.get("id") or row.get("session_id"))

async def _find_bot_chat(gw):
    rows = (await gw.rpc("session.list", title=TITLE, include_hidden=True)).get("sessions") or []
    return rows[0] if rows else None

def _hide(session_id):
    # The canonical gateway has no hide RPC (Desktop uses its REST API); write the flag the way Hermes' own
    # "sessions rename" and "sessions pin" commands do, through the profile's store.
    from hermes_constants import get_hermes_home
    from persistence_assembly import open_persistence, profile_scope
    with open_persistence(profile_scope(home=get_hermes_home()), eager=True) as store:
        record = store.sessions.get(session_id)
        if record is not None and not record.as_session_row().get("hidden"):
            store.sessions.set_hidden(session_id, True)

async def _ensure_bot_chat(gw, cwd):
    row = await _find_bot_chat(gw)
    if row:
        # A Bot Chat is always hidden: the agent is its only door. Hiding a visible one adopts it, as Desktop's
        # sweep does for a "Bot Chat" the CLI created.
        _hide(str(row["id"]))
        return {"session_id": _logical(row), "created": False}
    params = {"title": TITLE, "hidden": True, "follow_profile_config": True}
    if cwd:
        params["cwd"] = cwd
    # The canonical gateway titles the row as it creates it (and refuses a second "Bot Chat"); it has no separate
    # title call. A concurrent creator that took the title first is adopted by the lookup below.
    try:
        created = await gw.rpc("session.create", **params)
    except Exception as error:
        if "already in use" not in str(error).lower():
            raise
        created = {}
    row = await _find_bot_chat(gw)
    if not row:
        raise RuntimeError("Hermes did not register the Bot Chat")
    return {"session_id": _logical(row), "created": str(row.get("id")) == str(created.get("stored_session_id"))}

_DENIED_SOURCES = {"kanban", "tool", "oneshot"}

def _summary(row):
    return {"session_id": _logical(row), "title": row.get("title") or "", "started_at": row.get("started_at") or 0,
            "last_active": row.get("last_active") or row.get("started_at") or 0,
            "message_count": row.get("message_count") or 0, "archived": bool(row.get("archived")),
            "pinned": bool(row.get("pinned")),
            "revision": f'{row.get("message_count") or 0}:{row.get("transcript_revision") or 0}'}

def _read_sessions(known, limit):
    # A read of the profile's own store, as Desktop's session list reads it over REST: archived and pinned rows
    # included, hidden ones (the Bot Chat, group-chat plumbing) and internal sources left out. No gateway needed.
    from hermes_constants import get_hermes_home
    from persistence_assembly import open_persistence_reader
    from persistence.conversation.sessions import SessionOrder, SessionQuery, SessionWindow
    with open_persistence_reader(get_hermes_home()) as store:
        query = SessionQuery(order=SessionOrder.LAST_ACTIVE, include_archived=True, include_pinned=True)
        entries = store.sessions.list_sessions(query, SessionWindow(limit=limit), compact_rows=True,
                                               include_preview=False)
        recent, listed = [], {}
        for row in (entry.as_list_row() for entry in entries):
            if (row.get("title") or "") == TITLE or (row.get("source") or "").strip().lower() in _DENIED_SOURCES:
                continue
            summary = _summary(row)
            recent.append(summary)
            for key in (row.get("id"), row.get("_lineage_root_id")):
                if key:
                    listed[str(key)] = summary
        owns_bot_chat = store.sessions.get_by_title(TITLE) is not None
        states = {}
        for session_id in known:
            session_id = str(session_id)
            if session_id in listed:
                states[session_id] = listed[session_id]
                continue
            record = store.sessions.get(session_id)
            if record is not None:
                states[session_id] = _summary(record.as_session_row())
            elif owns_bot_chat:
                states[session_id] = None
        return {"recent": recent, "known": states}

def _model_state():
    # The payload Hermes' model pickers (the TUI, Desktop's model.options) are built from, read locally: no gateway.
    from hermes_cli.inventory import build_model_options_payload, load_picker_context
    payload = build_model_options_payload(load_picker_context(), include_unconfigured=True)
    current = str(payload.get("provider") or "")
    providers = []
    for row in payload.get("providers") or []:
        slug = str(row.get("slug") or "")
        if not slug or not (row.get("authenticated") or row.get("is_current") or slug == current):
            continue
        models = [str(m if isinstance(m, str) else (m.get("id") or m.get("name") or "")) for m in row.get("models") or []]
        providers.append({"slug": slug, "name": str(row.get("name") or slug), "authenticated": bool(row.get("authenticated")),
                          "models": [m for m in models if m]})
    return {"model": str(payload.get("model") or ""), "provider": current, "providers": providers}

def _set_model(provider, model):
    # Hermes' own switch, as "hermes model" and Desktop's picker make it: resolve the route, then persist it to the
    # profile's config.
    from hermes_cli.config import get_compatible_custom_providers, load_config
    from hermes_cli.model_switch import persist_model_selection, switch_model
    cfg = load_config()
    current = cfg.get("model") or {}
    if not isinstance(current, dict):
        current = {"default": str(current)}
    result = switch_model(
        raw_input=model, current_provider=str(current.get("provider") or ""),
        current_model=str(current.get("default") or ""), current_base_url=str(current.get("base_url") or ""),
        current_api_key="", is_global=True, explicit_provider=provider, user_providers=cfg.get("providers"),
        custom_providers=get_compatible_custom_providers(cfg))
    if not result.success:
        raise RuntimeError(result.error_message or "Hermes could not switch to that model")
    persist_model_selection(result)
    return {"model": result.new_model, "provider": result.target_provider}

def _config_state():
    # The profile's config as Hermes resolves it (user values over defaults), read locally: no gateway.
    from hermes_cli.config import load_config_readonly
    from hermes_cli.personality import active_personality_name, available_personalities, describe_personality
    cfg = load_config_readonly()
    def get(section, key, default):
        value = (cfg.get(section) or {}).get(key) if isinstance(cfg.get(section), dict) else None
        return default if value is None else value
    turns = get("agent", "max_turns", None)
    return {
        "personality": active_personality_name(cfg),
        "personalities": [{"name": name, "description": describe_personality(value, width=90)}
                          for name, value in sorted(available_personalities(cfg).items())],
        "show_reasoning": bool(get("display", "show_reasoning", False)),
        "memory_enabled": bool(get("memory", "memory_enabled", True)),
        "user_profile_enabled": bool(get("memory", "user_profile_enabled", True)),
        "compression_enabled": bool(get("compression", "enabled", True)),
        "max_turns": int(turns) if isinstance(turns, (int, float)) and not isinstance(turns, bool) else None,
        "cwd": str(get("terminal", "cwd", "") or ""),
    }

# What each settable key holds; "display.personality" goes through Hermes' own personality writer instead.
_SETTABLE = {"display.show_reasoning": bool, "memory.memory_enabled": bool, "memory.user_profile_enabled": bool,
             "compression.enabled": bool, "agent.max_turns": int, "terminal.cwd": str}

def _hermes_config_call(fn, *args):
    # Hermes' config commands print why they refuse to stderr, then exit; that message is the error.
    import contextlib, io
    err = io.StringIO()
    try:
        with contextlib.redirect_stderr(err):
            fn(*args)
    except SystemExit:
        raise RuntimeError(err.getvalue().strip().lstrip("✗").strip() or "Hermes refused the change") from None

def _set_config(key, value):
    if key == "display.personality":
        from hermes_cli.config import load_config_readonly
        from hermes_cli.personality import persist_personality, resolve_personality
        name, _prompt = resolve_personality(value, load_config_readonly())
        if not persist_personality(name):
            raise RuntimeError("Hermes could not save the personality")
        return _config_state()
    kind = _SETTABLE.get(key)
    if kind is None:
        raise ValueError("Obssistant does not change " + str(key))
    from hermes_cli.config import set_config_value, unset_config_value
    if value is None:
        # Only a limit can go back to Hermes' default, and only when the profile sets one.
        if kind is not int:
            raise ValueError(str(key) + " needs a value")
        if _config_state()["max_turns"] is not None:
            _hermes_config_call(unset_config_value, key)
        return _config_state()
    if kind is bool and not isinstance(value, bool):
        raise ValueError(str(key) + " takes true or false")
    if kind is int and (isinstance(value, bool) or not isinstance(value, int) or value < 1):
        raise ValueError(str(key) + " takes a whole number above 0")
    if kind is str and (not isinstance(value, str) or not value.strip()):
        raise ValueError(str(key) + " needs a value")
    _hermes_config_call(set_config_value, key, ("true" if value else "false") if kind is bool else str(value))
    return _config_state()

# The forever-chat is Hermes' own: Obssistant never renames, archives or deletes it (removing its view in the vault
# only removes the view; the next open binds a new one). Desktop retires a Bot Chat only from the agent.
_BOT_CHAT_GUARDED = {"rename", "archive", "delete"}
_MISSING = {"not_found", "session_not_found", "unknown_session"}

async def _mutate(gw, changes):
    from hermes_cli.gateway_mutations import PreparedMutations
    mutations = PreparedMutations()
    row = await _find_bot_chat(gw)
    bot_chat = {str(row.get(key)) for key in ("id", "resolved_id", "session_id", "_lineage_root_id") if row and row.get(key)}
    outcomes, failures = [], []
    for change in changes:
        session_id, operation = str(change["session_id"]), change["operation"]
        if operation in _BOT_CHAT_GUARDED and session_id in bot_chat:
            outcomes.append("kept")
            continue
        try:
            await mutations.apply(gw, session_id, operation, dict(change["payload"]))
            outcomes.append("done")
        except Exception as error:
            if str(error) in _MISSING:
                outcomes.append("missing")
            else:
                failures.append(str(error) or type(error).__name__)
    if failures:
        raise RuntimeError("; ".join(failures))
    return {"outcomes": outcomes}

_AVATAR_EXTS = ("png", "jpg", "jpeg", "webp")

def _avatar_file(home):
    from pathlib import Path
    for ext in _AVATAR_EXTS:
        path = Path(home) / "assets" / ("avatar." + ext)
        if path.is_file():
            return path
    return None

def _profiles():
    try:
        import hermes_yaml as yaml
    except ImportError:
        import yaml
    from pathlib import Path
    root = Path(os.environ["HERMES_HOME"])
    homes = [("default", root)]
    if (root / "profiles").is_dir():
        homes += sorted((p.name, p) for p in (root / "profiles").iterdir() if (p / "config.yaml").is_file())
    rows = []
    for name, home in homes:
        try:
            meta = yaml.safe_load((home / "profile.yaml").read_text()) or {}
        except Exception:
            meta = {}
        meta = meta if isinstance(meta, dict) else {}
        ui_meta = meta.get("ui_meta") if isinstance(meta.get("ui_meta"), dict) else {}
        bots = ui_meta.get("hermes-bots") if isinstance(ui_meta.get("hermes-bots"), dict) else {}
        avatar = _avatar_file(home)
        stat = avatar.stat() if avatar else None
        rows.append({
            "name": name,
            "title": str(bots.get("title") or meta.get("display_name") or ""),
            "description": str(meta.get("description") or ""),
            "hidden": bots.get("hidden") is True,
            "pinned": bots.get("pinned") is True,
            "avatar_rev": "%s:%d:%d" % (avatar.suffix, stat.st_size, stat.st_mtime_ns) if stat else None,
        })
    return rows

def _avatar():
    import base64
    path = _avatar_file(os.environ["HERMES_HOME"])
    # Hermes caps a profile's assets at 2 MB.
    if path is None or path.stat().st_size > 2000000:
        return {"data": None}
    return {"data": base64.b64encode(path.read_bytes()).decode("ascii")}

async def _run(request):
    if request["op"] == "profiles":
        return _profiles()
    if request["op"] == "avatar":
        return _avatar()
    if request["op"] == "read-sessions":
        return _read_sessions(request.get("known") or [], max(1, min(500, int(request.get("limit") or 200))))
    if request["op"] == "model-state":
        return _model_state()
    if request["op"] == "set-model":
        return _set_model(str(request["provider"]), str(request["model"]))
    if request["op"] == "read-config":
        return _config_state()
    if request["op"] == "set-config":
        return _set_config(str(request["key"]), request.get("value"))
    from hermes_cli.gateway_client import connect_gateway
    async with connect_gateway() as gw:
        if request["op"] == "ensure-bot-chat":
            return await _ensure_bot_chat(gw, request.get("cwd"))
        if request["op"] == "mutate":
            return await _mutate(gw, request.get("changes") or [])
        raise ValueError("unknown bridge operation")

def _main():
    import asyncio
    try:
        request = json.loads(os.environ["${BRIDGE_REQUEST_ENV}"])
        _emit({"ok": True, "result": asyncio.run(_run(request))})
    except BaseException as error:
        _emit({"ok": False, "error": str(error) or type(error).__name__})

_main()
`;

/** The arguments and stdin that run the bridge with the `hermes` launcher. */
export function hermesBridgeInvocation(): { readonly args: readonly string[]; readonly input: string } {
  const encoded = Buffer.from(BRIDGE_SOURCE, 'utf8').toString('base64');
  return {
    args: ['--run-module', 'code'],
    input: `import base64;exec(compile(base64.b64decode('${encoded}').decode(),'obssistant-bridge','exec'))\n`,
  };
}

/** The bridge's answer from its stdout (the console also prints prompts there); throws with Hermes' own message. */
export function parseHermesBridgeOutput<T>(stdout: string): T {
  const line = stdout.split('\n').map(text => text.slice(text.indexOf(RESULT_MARKER))).find(text => text.startsWith(RESULT_MARKER));
  if (!line) throw new Error('Hermes did not answer. Update Hermes, or check that `hermes --run-module code` runs.');
  const payload = JSON.parse(line.slice(RESULT_MARKER.length)) as { ok: boolean; result?: T; error?: string };
  if (!payload.ok) throw new Error(payload.error || 'Hermes refused the request.');
  return payload.result as T;
}

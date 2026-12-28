/**
 * Obssistant shows one conversation per chat view: there is no tab bar, and anything that would open
 * a new tab (New tab, Mod-click in the session list, Undo close) replaces the shown conversation
 * instead. The tab machinery stays intact underneath so upstream Claudian changes still merge.
 */
export const SINGLE_CONVERSATION_VIEW = true;

/**
 * Obssistant's settings talk about one agent, Hermes, and its Bots, in the General, Bots, Hermes and Advanced tabs.
 * The Grok Bots tab signs in to the user's bots from xAI's Grok Bot app.
 * Claudian's Providers and Skills tabs, and the controls Hermes never reads (custom system prompt, user name), stay in
 * code behind this flag so upstream Claudian changes still merge.
 */
export const OBSSISTANT_SETTINGS_LAYOUT = true;

/** The one agent the Obssistant settings layout shows. */
export const OBSSISTANT_AGENT_PROVIDER_ID = 'hermes';

/** The user's Grok Bots, which the Grok Bots tab adds. */
export const OBSSISTANT_GROK_BOT_PROVIDER_ID = 'grokbot';

import type { BotAvatarSource } from '@/core/bots/botAvatarImage';
import { t } from '@/i18n/i18n';
import type { TranslationKey } from '@/i18n/types';
import { renderBotAvatar } from '@/shared/components/BotAvatar';

const WELCOME_BRAND_NAME = 'Obssistant';

/** These bubble from the welcome's buttons to the chat view: connect a server, use this computer, use Grok Bots. */
export const SERVER_BOT_REQUEST_EVENT = 'obssistant:server-bots';
export const LOCAL_BOT_REQUEST_EVENT = 'obssistant:local-bots';
export const GROK_BOT_REQUEST_EVENT = 'obssistant:grok-bots';
const WELCOME_AVATAR_SIZE = 76;

/** The Bot a blank or empty session talks to, shown in place of the brand. */
export interface WelcomeBot {
  readonly name: string;
  readonly description: string;
  /** Whether the session is the Bot's canonical Bot Chat (or will become it). */
  readonly isBotChat: boolean;
  /** The Bot lives in its provider's own app (Grok Bot). */
  readonly isChatOnly?: boolean;
  readonly avatar?: BotAvatarSource;
}

export interface WelcomeContent {
  readonly greeting?: string;
  readonly bot?: WelcomeBot | null;
  /** The vault has no bot yet: ask where the user's bots run. */
  readonly offerSetup?: boolean;
}

function toWelcomeContent(content: string | WelcomeContent | undefined): WelcomeContent {
  return typeof content === 'string' ? { greeting: content } : content ?? {};
}

/**
 * The home page always reads "Obssistant: Personal AI for Obsidian", whichever Bot the session talks to. The
 * greeting callers pass is not shown; it stays in the content type so upstream Claudian callers keep compiling.
 */
export function renderWelcomeContent(
  welcomeEl: HTMLElement,
  content?: string | WelcomeContent,
): void {
  const { bot, offerSetup } = toWelcomeContent(content);
  // A redraw keeps the mounted Linked content selector rather than orphaning it.
  const linkedContentEl = welcomeEl.querySelector<HTMLElement>(':scope > .claudian-welcome-linked-content');
  welcomeEl.empty();
  welcomeEl.toggleClass('claudian-welcome--bot', !!bot);
  const avatar = renderBotAvatar(welcomeEl, bot?.name ?? '', WELCOME_AVATAR_SIZE, bot?.avatar);
  avatar.addClass('claudian-welcome-avatar');
  welcomeEl.createDiv({ cls: 'claudian-welcome-greeting claudian-welcome-text', text: WELCOME_BRAND_NAME });
  welcomeEl.createDiv({ cls: 'claudian-welcome-copy', text: t('chat.welcome.tagline') });
  if (bot?.isBotChat) {
    const hint = bot.isChatOnly ? 'chat.bots.grok.welcomeHint' : 'chat.bots.welcomeHint';
    welcomeEl.createDiv({ cls: 'claudian-welcome-hint', text: t(hint, { name: bot.name }) });
  }
  if (offerSetup) {
    const setup = welcomeEl.createDiv({ cls: 'claudian-welcome-setup' });
    setup.createEl('p', { text: t('chat.bots.setup.welcome') });
    const addButton = (text: string, event: string, cls = ''): void => {
      const button = setup.createEl('button', { cls, text, attr: { type: 'button' } });
      button.addEventListener('click', () => { button.dispatchEvent(new CustomEvent(event, { bubbles: true })); });
    };
    addButton(t('chat.bots.setup.openServer'), SERVER_BOT_REQUEST_EVENT, 'mod-cta');
    addButton(t('chat.bots.setup.openLocal'), LOCAL_BOT_REQUEST_EVENT);
    addButton(t('chat.bots.setup.openGrok'), GROK_BOT_REQUEST_EVENT);
  }

  if (linkedContentEl) welcomeEl.appendChild(linkedContentEl);
  else welcomeEl.createDiv({ cls: 'claudian-welcome-linked-content' });
}

export function createWelcomeElement(
  parentEl: HTMLElement,
  content?: string | WelcomeContent,
): HTMLElement {
  const welcomeEl = parentEl.createDiv({ cls: 'claudian-welcome' });
  renderWelcomeContent(welcomeEl, content);
  return welcomeEl;
}

/**
 * Picks a welcome greeting for the day and hour of `now`, personalized when a name is set.
 * `random` is a number in [0, 1) that selects among the candidates.
 */
export function pickWelcomeGreeting(name: string | undefined, now: Date, random: number): string {
  const hour = now.getHours();
  const day = now.getDay(); // 0 = Sunday, 6 = Saturday

  const personalize = (unnamed: TranslationKey, named: TranslationKey): string =>
    name ? t(named, { name }) : t(unnamed);

  const dayGreetings: Record<number, string[]> = {
    0: [
      personalize('chat.welcome.sunday', 'chat.welcome.sundayNamed'),
      t('chat.welcome.sundaySession'),
      t('chat.welcome.weekend'),
    ],
    1: [
      personalize('chat.welcome.monday', 'chat.welcome.mondayNamed'),
      personalize('chat.welcome.backAtIt', 'chat.welcome.backAtItNamed'),
    ],
    2: [personalize('chat.welcome.tuesday', 'chat.welcome.tuesdayNamed')],
    3: [personalize('chat.welcome.wednesday', 'chat.welcome.wednesdayNamed')],
    4: [personalize('chat.welcome.thursday', 'chat.welcome.thursdayNamed')],
    5: [
      personalize('chat.welcome.friday', 'chat.welcome.fridayNamed'),
      personalize('chat.welcome.fridayFeeling', 'chat.welcome.fridayFeelingNamed'),
    ],
    6: [
      personalize('chat.welcome.saturday', 'chat.welcome.saturdayNamed'),
      personalize('chat.welcome.weekend', 'chat.welcome.weekendNamed'),
    ],
  };

  const timeGreetings = (): string[] => {
    if (hour >= 5 && hour < 12) {
      return [
        personalize('chat.welcome.morning', 'chat.welcome.morningNamed'),
        t('chat.welcome.coffee', { brand: WELCOME_BRAND_NAME }),
      ];
    } else if (hour >= 12 && hour < 18) {
      return [
        personalize('chat.welcome.afternoon', 'chat.welcome.afternoonNamed'),
        personalize('chat.welcome.hey', 'chat.welcome.heyNamed'),
        personalize('chat.welcome.howGoing', 'chat.welcome.howGoingNamed'),
      ];
    } else if (hour >= 18 && hour < 22) {
      return [
        personalize('chat.welcome.evening', 'chat.welcome.eveningNamed'),
        personalize('chat.welcome.eveningShort', 'chat.welcome.eveningShortNamed'),
        personalize('chat.welcome.howDay', 'chat.welcome.howDayNamed'),
      ];
    }
    return [t('chat.welcome.nightOwl'), personalize('chat.welcome.eveningShort', 'chat.welcome.eveningShortNamed')];
  };

  const generalGreetings = [
    personalize('chat.welcome.hey', 'chat.welcome.heyNamed'),
    personalize('chat.welcome.hiHow', 'chat.welcome.hiHowNamed'),
    personalize('chat.welcome.howGoing', 'chat.welcome.howGoingNamed'),
    personalize('chat.welcome.welcomeBack', 'chat.welcome.welcomeBackNamed'),
    personalize('chat.welcome.whatsNew', 'chat.welcome.whatsNewNamed'),
    ...(name ? [t('chat.welcome.returnsNamed', { name })] : []),
    t('chat.welcome.right'),
  ];

  const greetings = [
    ...(dayGreetings[day] || []),
    ...timeGreetings(),
    ...generalGreetings,
  ];

  return greetings[Math.floor(random * greetings.length)];
}

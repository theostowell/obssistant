import type { BotAvatarSource } from '@/core/bots/botAvatarImage';
import { createProviderIconSvg } from '@/shared/icons';

const SVG_NS = 'http://www.w3.org/2000/svg';
let gradientCount = 0;

function svgEl<K extends keyof SVGElementTagNameMap>(
  doc: Document,
  tag: K,
  attrs: Record<string, string | number>,
): SVGElementTagNameMap[K] {
  const element = doc.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, String(value));
  return element;
}

/**
 * Draws a Bot's mark: its profile's picture once it loads, else its provider's Bot icon, else the Obssistant
 * rounded square, lit from the top left. Toggle `is-working` on the returned element to make it bob while the Bot works.
 */
export function renderBotAvatar(parentEl: HTMLElement, _name: string, size: number, avatar: BotAvatarSource = {}): HTMLElement {
  const { imageUrl, icon } = avatar;
  const doc = parentEl.ownerDocument;
  const gradientId = `claudian-bot-avatar-${(gradientCount += 1)}`;

  const wrapper = parentEl.createDiv({ cls: 'claudian-bot-avatar' });
  wrapper.setAttribute('aria-hidden', 'true');
  wrapper.style.setProperty('--claudian-bot-avatar-size', `${size}px`);

  const svg = svgEl(doc, 'svg', { viewBox: '0 0 100 100', width: size, height: size, 'aria-hidden': 'true' });
  const defs = svgEl(doc, 'defs', {});
  const gradient = svgEl(doc, 'radialGradient', { id: gradientId, cx: '30%', cy: '25%', r: '85%' });
  gradient.append(
    svgEl(doc, 'stop', { offset: '0%', 'stop-color': '#bea3ff' }),
    svgEl(doc, 'stop', { offset: '45%', 'stop-color': '#9f78ff' }),
    svgEl(doc, 'stop', { offset: '100%', 'stop-color': '#6a3cf9' }),
  );
  defs.append(gradient);
  svg.append(defs);

  const body = svgEl(doc, 'g', { class: 'claudian-bot-avatar-body' });
  body.append(icon
    ? createProviderIconSvg(icon, { parent: wrapper, width: 100, height: 100 })
    : svgEl(doc, 'rect', { x: 0, y: 0, width: 100, height: 100, rx: 23, ry: 23, fill: `url(#${gradientId})` }));
  svg.append(body);
  wrapper.appendChild(svg);
  if (imageUrl) {
    const image = wrapper.createEl('img', { cls: 'claudian-bot-avatar-image', attr: { src: imageUrl, alt: '' } });
    image.addEventListener('load', () => { wrapper.addClass('has-image'); }, { once: true });
    image.addEventListener('error', () => { image.remove(); }, { once: true });
  }
  return wrapper;
}

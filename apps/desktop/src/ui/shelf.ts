import type { GiftChoice } from '../shared/types';
import { GIFT_TEMPLATES } from '@jlc-magpie/bricks';
import shelf from '../../shelf/shelf.json';
import { giftFrom } from '../server/understand';
import { h } from './dom';

const place = (box: number[]) => `left:${box[0]}%;top:${box[1]}%;width:${box[2]}%;height:${box[3]}%`;

export function shelfView(pick: (template: string) => void): HTMLElement {
	const lights = shelf.items.map((item, k) => h('div', { class: `lights ${giftFrom(item.id).effect}`, style: `--k:${k}` }, item.layers.map((layer, i) => h('img', { src: `/shelf/${layer.src}`, alt: '', style: `${place(layer.box)};--i:${i}`, draggable: 'false' }))));
	const box = h('div', { class: 'shelf', style: `--ratio:${shelf.size[0]! / shelf.size[1]!}` });
	const aim = (i: number) => {
		box.classList.toggle('aim', i >= 0);
		lights.forEach((l, k) => l.classList.toggle('on', k === i));
	};
	const spots = shelf.items.map((item, i) => {
		const t = GIFT_TEMPLATES.find(x => x.id === item.id)!;
		return h('button', { style: `left:${item.x - 1}%;width:${item.w + 2}%;--under:${shelf.under}%`, onclick: () => pick(item.id), onpointerenter: () => aim(i), onpointerleave: () => aim(-1), onfocus: () => aim(i), onblur: () => aim(-1) }, h('b', {}, t.name.zh), h('small', {}, t.occasion.zh.split('、')[0]!));
	});
	box.append(h('img', { class: 'room', src: '/shelf/base.webp', alt: '', draggable: 'false' }), ...lights, ...spots);
	return box;
}

export function photoOf(gift: GiftChoice): string | undefined {
	const t = giftFrom(gift.template);
	const key = (g: GiftChoice) => JSON.stringify([g.shape, g.image, g.width, g.height, g.leds, g.text, g.effect, g.color, g.mask]);
	return key(t) === key(gift) ? `/shelf/${gift.template}.webp` : undefined;
}

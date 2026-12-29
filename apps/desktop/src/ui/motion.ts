import { h } from './dom';

export const still = window.matchMedia('(prefers-reduced-motion: reduce)');

export function enter(node: HTMLElement): void {
	node.classList.add('enter');
	setTimeout(() => node.classList.remove('enter'), 2400);
}

/** 选中的那一条底色滑过去，不是一闪 */
export function glider(host: HTMLElement): () => void {
	const pill = h('i', { 'class': 'glider', 'aria-hidden': 'true' });
	host.prepend(pill);
	const put = () => {
		const now = host.querySelector<HTMLElement>('[aria-current]');
		pill.style.opacity = now?.offsetWidth ? '1' : '0';
		if (!now?.offsetWidth)
			return;
		const [a, b] = [now.getBoundingClientRect(), host.getBoundingClientRect()];
		pill.style.width = `${a.width}px`;
		pill.style.height = `${a.height}px`;
		pill.style.transform = `translate(${a.left - b.left}px, ${a.top - b.top}px)`;
	};
	const jump = () => {
		pill.classList.remove('slide');
		put();
	};
	new ResizeObserver(jump).observe(host);
	host.addEventListener('scroll', jump, true);
	return () => {
		put();
		// 第一次直接放好，之后才滑
		requestAnimationFrame(() => pill.classList.add('slide'));
	};
}

/** 做成了：一圈灯散开 */
export function cheer(host: HTMLElement): void {
	if (still.matches)
		return;
	const ring = h('div', { 'class': 'cheer', 'aria-hidden': 'true' }, Array.from({ length: 24 }, (_, i) => h('i', { style: `--a:${i * 15}deg;--c:hsl(${i * 15} 95% 66%);--far:${i % 2 ? 15 : 22}rem;--wait:${(i % 3) * 50}ms` })));
	host.append(ring);
	setTimeout(() => ring.remove(), 1700);
}

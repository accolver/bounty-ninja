import { mount, unmount } from 'svelte';
import { afterEach, describe, expect, it } from 'vitest';

const { default: MarkdownViewer } = await import('$lib/components/shared/MarkdownViewer.svelte');

afterEach(() => {
	document.body.replaceChildren();
});

async function renderContent(content: string) {
	const component = mount(MarkdownViewer, { target: document.body, props: { content } });
	expect(document.querySelector('.markdown-viewer')?.innerHTML).not.toBe('');
	return component;
}

describe('MarkdownViewer sanitization boundary', () => {
	it('renders Markdown without loading an editor runtime', async () => {
		const component = await renderContent('# Heading\n\n- one\n- two');
		expect(document.querySelector('h1')?.textContent).toBe('Heading');
		expect(document.querySelectorAll('li')).toHaveLength(2);
		await unmount(component);
	});

	it('removes executable markup before live DOM insertion', async () => {
		const component = await renderContent(
			'<script>alert(1)</script><svg onload="alert(2)"></svg><p onclick="alert(3)">safe</p>'
		);

		expect(document.querySelector('script')).toBeNull();
		expect(document.querySelector('svg')).toBeNull();
		expect(document.querySelector('[onclick]')).toBeNull();
		expect(document.body.textContent).toContain('safe');
		await unmount(component);
	});

	it('removes unsafe URLs and hardens safe links', async () => {
		const component = await renderContent(
			'<a href="javascript:alert(1)">bad</a><a href="https://example.com/path">good</a>'
		);
		const links = document.querySelectorAll('a');

		expect(links).toHaveLength(2);
		expect(links[0].hasAttribute('href')).toBe(false);
		expect(links[1].getAttribute('href')).toBe('https://example.com/path');
		expect(links[1].getAttribute('rel')).toBe('noopener noreferrer');
		await unmount(component);
	});

	it('strips class/id attributes and converts remote images to opt-in links', async () => {
		const component = await renderContent(
			'<div class="fixed inset-0 z-50" id="overlay">Overlay</div><img src="https://example.com/pic.png" alt="pic"><img src="https://127.0.0.1/private.png" alt="priv">'
		);
		const overlay = document.querySelector('.markdown-viewer div');
		expect(overlay?.hasAttribute('class')).toBe(false);
		expect(overlay?.hasAttribute('id')).toBe(false);

		expect(document.querySelectorAll('.markdown-viewer img')).toHaveLength(0);
		const links = document.querySelectorAll('.markdown-viewer a');
		expect(links).toHaveLength(1);
		expect(links[0].getAttribute('href')).toBe('https://example.com/pic.png');
		expect(links[0].getAttribute('rel')).toBe('noopener noreferrer');
		expect(links[0].textContent).toBe('[Image: pic]');
		await unmount(component);
	});
});

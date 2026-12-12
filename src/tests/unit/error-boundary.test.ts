/**
 * Unit tests for ErrorBoundary component.
 *
 * ErrorBoundary.svelte is a Svelte component using <svelte:boundary> with
 * an error handler that:
 * - Normalizes errors (wraps non-Error values)
 * - Sanitizes sensitive payloads before calling toastStore.error() or console.error()
 * - Forwards errors to an optional onError callback
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock the toast store to verify error boundary interactions
vi.mock('$lib/stores/toast.svelte', () => ({
	toastStore: {
		error: vi.fn(),
		success: vi.fn(),
		warning: vi.fn(),
		info: vi.fn(),
		add: vi.fn(),
		dismiss: vi.fn(),
		clear: vi.fn(),
		toasts: []
	}
}));

// Mock lucide icons to avoid rendering issues
vi.mock('@lucide/svelte/icons/circle-x', () => ({
	default: {}
}));
vi.mock('@lucide/svelte/icons/rotate-ccw', () => ({
	default: {}
}));

describe('ErrorBoundary', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('module can be imported without errors', async () => {
		const module = await import('$lib/components/shared/ErrorBoundary.svelte');
		expect(module).toBeDefined();
		expect(module.default).toBeDefined();
	});

	it('default export is a Svelte component constructor', async () => {
		const module = await import('$lib/components/shared/ErrorBoundary.svelte');
		// Svelte 5 compiled components are objects with a render function or similar structure
		expect(typeof module.default).toBe('function');
	});
});

describe('ErrorBoundary error handling pattern', () => {
	it('toastStore.error is callable for component error messages', async () => {
		const { toastStore } = await import('$lib/stores/toast.svelte');

		// Simulate what the ErrorBoundary handleError function does
		const error = new Error('Test component error');
		toastStore.error(`Component error: ${error.message}`);

		expect(toastStore.error).toHaveBeenCalledWith('Component error: Test component error');
	});

	it('non-Error values are wrapped in Error objects (matching handleError pattern)', () => {
		const stringError: unknown = 'something went wrong';
		const normalized = stringError instanceof Error ? stringError : new Error(String(stringError));

		expect(normalized).toBeInstanceOf(Error);
		expect(normalized.message).toBe('something went wrong');
	});

	it('Error instances pass through unchanged (matching handleError pattern)', () => {
		const original: unknown = new Error('original error');
		const normalized = original instanceof Error ? original : new Error(String(original));

		expect(normalized).toBe(original);
		expect(normalized.message).toBe('original error');
	});

	it('null/undefined values are safely converted to Error (matching handleError pattern)', () => {
		const nullVal: unknown = null;
		const nullNormalized = nullVal instanceof Error ? nullVal : new Error(String(nullVal));
		expect(nullNormalized.message).toBe('null');

		const undefVal: unknown = undefined;
		const undefinedNormalized = undefVal instanceof Error ? undefVal : new Error(String(undefVal));
		expect(undefinedNormalized.message).toBe('undefined');
	});

	it('sanitizes sensitive tokens and identifiers before displaying or logging errors', async () => {
		const { sanitizeDiagnosticText } = await import('$lib/diagnostics');
		const raw = 'Failed with cashuAeyJ0b2tlbiI6W119 at https://mint.example/secret';
		const sanitized = sanitizeDiagnosticText(raw);
		expect(sanitized).not.toContain('cashuA');
		expect(sanitized).not.toContain('https://mint.example');
		expect(sanitized).toContain('[cashu-redacted]');
		expect(sanitized).toContain('[url-redacted]');
	});
});

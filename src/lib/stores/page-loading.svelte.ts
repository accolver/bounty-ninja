/**
 * Shared reactive signal for the full-page loading overlay.
 * Pages set this to true while their loading overlay is visible,
 * allowing the layout to hide the footer during loading.
 */
class PageLoadingState {
	#active = $state(false);
	/** When true, the navbar logo should be visible (fades in after loading overlay exits). */
	#navLogoVisible = $state(true);
	#navLogoTimer: ReturnType<typeof setTimeout> | null = null;

	get active(): boolean {
		return this.#active;
	}

	set active(value: boolean) {
		this.#active = value;
		if (value) {
			// When loading starts, cancel any pending reveal and hide the navbar logo
			this.#clearNavLogoTimer();
			this.#navLogoVisible = false;
		} else if (!this.#navLogoVisible && !this.#navLogoTimer) {
			// Safety fallback if the overlay unmounts before onoutroend fires
			this.showNavLogo(600);
		}
	}

	get navLogoVisible(): boolean {
		return this.#navLogoVisible;
	}

	/** Call after loading overlay has exited to trigger the navbar logo fade-in with a delay. */
	showNavLogo(delayMs = 1000): void {
		this.#clearNavLogoTimer();
		if (delayMs <= 0) {
			this.#navLogoVisible = true;
			return;
		}
		this.#navLogoTimer = setTimeout(() => {
			this.#navLogoTimer = null;
			this.#navLogoVisible = true;
		}, delayMs);
	}

	#clearNavLogoTimer(): void {
		if (this.#navLogoTimer) {
			clearTimeout(this.#navLogoTimer);
			this.#navLogoTimer = null;
		}
	}
}

export const pageLoading = new PageLoadingState();

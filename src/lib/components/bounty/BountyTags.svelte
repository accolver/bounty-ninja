<script lang="ts">
	const { tags }: { tags: string[] } = $props();
	const uniqueTags = $derived([...new Set(tags)]);
</script>

{#if uniqueTags.length > 0}
	<ul class="flex flex-wrap gap-1.5" aria-label="Bounty tags">
		{#each uniqueTags as tag (tag)}
			<li>
				<span
					class="inline-block rounded-full border border-muted-foreground bg-transparent px-2 py-0.5 text-xs text-muted-foreground"
				>
					{tag}
				</span>
			</li>
		{/each}
	</ul>
{/if}

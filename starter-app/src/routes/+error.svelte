<script lang="ts">
  //============================================================================
  // SvelteKit renders this for errors IT handles: a load/action that throws, an
  // SSR render error, or a 404 - shown INSIDE +layout.svelte, so the titlebar +
  // Assistant button stay reachable. It shares the recovery UI with the
  // client-render <svelte:boundary> in +layout.svelte. (A client component
  // render crash goes to that boundary, not here.)
  //============================================================================

  import { page } from '$app/state';
  import RecoveryCard from '$lib/client/RecoveryCard.svelte';
</script>

<RecoveryCard detail={[page.status, page.error?.message].filter(Boolean).join(' ')} />

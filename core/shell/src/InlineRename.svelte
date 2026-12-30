<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  Renaming in place (a conversation, a version): the field opens focused with
  the name selected; Enter or clicking away saves, Escape cancels. `oncommit`
  gets the name with its spaces collapsed and trimmed (it may be empty: the
  caller decides what an empty name means).
-->
<script lang="ts">
  import { untrack } from 'svelte';

  let {
    value,
    label,
    oncommit,
    oncancel,
  }: {
    value: string;
    label: string;
    oncommit: (name: string) => void;
    oncancel: () => void;
  } = $props();

  let draft = $state(untrack(() => value));
  /**
   * Enter / Escape end it; the blur that follows (the field goes away) must not
   * again
   */
  let done = false;

  function commit() {
    if (done) return;
    done = true;
    oncommit(draft.replace(/\s+/g, ' ').trim());
  }

  function cancel() {
    if (done) return;
    done = true;
    oncancel();
  }

  function focusSelect(node: HTMLInputElement) {
    node.focus();
    node.select();
  }
</script>

<input
  class="a-rename"
  bind:value={draft}
  spellcheck="false"
  autocomplete="off"
  autocorrect="off"
  aria-label={label}
  onkeydown={(e) => {
    // A key that confirms an IME composition (Japanese) is not a submit.
    if (e.isComposing) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      commit();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      cancel();
    }
  }}
  onblur={commit}
  use:focusSelect />

<style>
  .a-rename {
    flex: 1 1 auto;
    min-width: 0;
    width: 100%;
    padding: 3px 6px;
    font-size: 13px;
    border: 1px solid rgba(194, 84, 44, 0.5);
    border-radius: 5px;
    background: var(--input-bg-deep, revert);
    color: var(--input-text-soft, revert);
  }
</style>

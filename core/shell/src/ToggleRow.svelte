<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  An on/off setting row: its label and help on the left, a toggle switch on the
  right (mirrors the app window's Settings > Appearance rows). `onchange` gets
  the new state; `checked` can also be bound.
-->
<script lang="ts">
  let {
    label,
    help,
    checked = $bindable(false),
    disabled = false,
    ariaLabel,
    onchange,
  }: {
    label: string;
    help?: string;
    checked?: boolean;
    disabled?: boolean;
    ariaLabel?: string;
    onchange?: (checked: boolean) => void;
  } = $props();
</script>

<div class="a-toggle-row">
  <div class="a-toggle-text">
    <span class="a-toggle-label">{label}</span>
    {#if help}<span class="a-help">{help}</span>{/if}
  </div>
  <label class="switch">
    <input
      type="checkbox"
      aria-label={ariaLabel}
      bind:checked
      {disabled}
      onchange={(e) => onchange?.(e.currentTarget.checked)} />
    <span class="switch-track"></span>
  </label>
</div>

<style>
  .a-toggle-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }
  .a-toggle-text {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }
  .a-toggle-label {
    font-size: 13px;
  }
</style>

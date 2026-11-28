<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  Icons several components draw. The pencil of a list row's Rename button (the
  conversation history and Settings > Changes history, sized by the shared
  .a-row-act). The linked folder's "Open folder" / "Open in terminal" button
  icons (Settings > Version control and the Git dialog, sized by the shared
  .a-icon-btn), the Git logo of the "Git" buttons (the terminal mode's toolbar
  button, the chat's "Git: …" chip and Settings' "Git"), and the Tweakable
  glyph's outline: a snippet renders in its own component's CSS scope, so a
  component styling the glyph draws its own <svg> with GLYPH_PATH.
-->
<script module lang="ts">
  export { folderIcon, gitLogo, pencilIcon, terminalIcon };

  /**
   * The Tweakable glyph (viewBox 0 0 24 24), plus its eye: <circle cx="14.75"
   * cy="10" r="1.48" />.
   */
  export const GLYPH_PATH =
    'M13.29 0L13.9 0.04L14.68 0.14L15.44 0.3L16.18 0.51L16.91 0.79L17.47 1.04L18.14 1.41L18.81 1.85L19.44 2.33L20.04 2.88L20.56 3.44L21.05 4.05L21.39 4.54L21.8 5.23L22.07 5.77L22.36 6.47L22.56 7.05L22.76 7.77L22.88 8.44L22.97 9.12L23 9.84L22.99 10.52L22.93 11.19L22.84 11.81L22.66 12.57L22.42 13.34L22.14 14.05L21.79 14.77L21.39 15.44L20.93 16.08L20.54 16.55L20.12 17L20 17.13L20 23.01L19.96 23.29L19.87 23.5L19.73 23.68L19.55 23.84L19.34 23.94L19.01 24L13.03 24L13.56 23.48L14.04 22.93L14.46 22.35L14.77 21.83L15.09 21.18L15.36 20.47L15.53 19.85L15.65 19.23L15.73 18.56L15.75 18.02L15.75 15.1L15.76 15.1L15.75 13.93L15.75 12.79L16.09 12.64L17.64 14.32L18.13 13.95L18.57 13.53L18.95 13.06L19.07 12.89L17.39 11.34L17.56 10.92L19.85 11.01L19.93 10.41L19.95 9.8L19.89 9.2L19.85 8.99L17.56 9.08L17.39 8.66L19.07 7.11L18.7 6.62L18.28 6.18L17.81 5.8L17.64 5.68L16.09 7.36L15.67 7.19L15.76 4.9L15.16 4.82L14.55 4.8L13.95 4.86L13.74 4.9L13.83 7.19L13.41 7.36L11.86 5.68L11.37 6.05L10.93 6.47L10.55 6.94L10.43 7.11L12.11 8.66L11.94 9.08L9.65 8.99L9.57 9.59L9.55 10.2L9.61 10.8L9.65 11.01L11.94 10.92L12.11 11.34L10.43 12.89L10.8 13.38L11.22 13.82L11.69 14.2L11.86 14.32L13.41 12.64L13.75 12.79L13.75 13.93L13.75 14.87L13.75 18.03L13.71 18.65L13.59 19.39L13.42 19.97L13.14 20.63L12.8 21.23L12.41 21.77L11.97 22.26L11.48 22.7L10.94 23.08L10.34 23.41L9.74 23.66L9.14 23.84L8.47 23.96L7.95 24L5.99 24L5.43 23.95L4.83 23.76L4.35 23.51L3.91 23.15L3.5 22.66L3.24 22.18L3.06 21.61L3 21.13L3 17.62L1.54 16.89L1.25 16.67L1.08 16.39L1 16.09L1.02 15.78L1.06 15.66L3 10.81L3 9.91L3.03 9.2L3.1 8.58L3.21 7.93L3.38 7.25L3.56 6.67L3.85 5.94L4.13 5.36L4.51 4.71L4.86 4.19L5.23 3.7L5.63 3.24L6.08 2.78L6.67 2.26L7.17 1.88L7.67 1.54L8.19 1.24L8.75 0.95L9.31 0.71L10.07 0.44L10.68 0.27L11.44 0.12L12.06 0.04L12.68 0Z';
</script>

{#snippet pencilIcon()}
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d="M12 20h9" />
    <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
  </svg>
{/snippet}

{#snippet folderIcon()}
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path
      d="M7.5,4.5l-2-3H.5V13A1.5,1.5,0,0,0,2,14.5H14A1.5,1.5,0,0,0,15.5,13V4.5Z"
      fill="none"
      stroke="currentColor"
      stroke-linecap="round"
      stroke-linejoin="round" />
  </svg>
{/snippet}

{#snippet terminalIcon()}
  <svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">
    <path d="M4,4V1H1C0.448,1,0,1.448,0,2v2H4z" />
    <path d="M24,4V2c0-0.552-0.448-1-1-1H6v3H24z" />
    <path
      d="M0,6v16c0,0.552,0.448,1,1,1h22c0.552,0,1-0.448,1-1V6H0z M8.707,14.707L5,18.414L3.586,17l3-3l-3-3L5,9.586 l3.707,3.707C9.098,13.684,9.098,14.316,8.707,14.707z M17,18h-6v-2h6V18z" />
  </svg>
{/snippet}

{#snippet gitLogo()}
  <svg viewBox="0 0 78 78" aria-hidden="true">
    <path
      fill="#f03c2e"
      transform="translate(10 10) rotate(-45 29 29)"
      d="M5,58c-2.76142,0 -5,-2.23858 -5,-5v-48c0,-2.76142 2.23858,-5 5,-5h33v12.54404c-2.06553,0.94801 -3.5,3.03446 -3.5,5.45596c0,0.73514 0.13221,1.43941 0.37415,2.09031l-15.28384,15.28384c-0.6509,-0.24194 -1.35517,-0.37415 -2.09031,-0.37415c-3.31371,0 -6,2.68629 -6,6c0,3.31371 2.68629,6 6,6c3.31371,0 6,-2.68629 6,-6c0,-0.73514 -0.13221,-1.43941 -0.37415,-2.09031l14.87415,-14.87415l0,11.50851c-2.06553,0.94801 -3.5,3.03446 -3.5,5.45596c0,3.31371 2.68629,6 6,6c3.31371,0 6,-2.68629 6,-6c0,-2.42149 -1.43447,-4.50795 -3.5,-5.45596l0,-12.08808c2.06553,-0.94801 3.5,-3.03446 3.5,-5.45596c0,-2.42149 -1.43447,-4.50795 -3.5,-5.45596l0,-12.54404h10c2.76142,0 5,2.23858 5,5v48c0,2.76142 -2.23858,5 -5,5z" />
  </svg>
{/snippet}

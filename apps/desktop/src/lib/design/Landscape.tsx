export default function Landscape() {
  return (
    <svg aria-hidden="true" width="100%" height="100%" viewBox="0 0 480 180"
      preserveAspectRatio="xMaxYMax slice" fill="var(--color-accent)">
      <circle cx="335" cy="60" r="33" fill="var(--color-surface)" stroke="var(--border-strong)" />
      <path opacity=".12" d="M0 160 132 98 173 107 250 57 325 109 420 39 480 76V180H0Z" />
      <path opacity=".28" d="M0 180Q95 158 168 124T255 97L330 123 435 81 480 90V180Z" />
      <path opacity=".5" d="M50 180Q125 157 176 127T283 122Q343 141 404 99T480 80V180Z" />
      <path opacity=".85" d="M119 180Q201 151 261 149T386 127Q442 103 480 105V180Z" />
      <path fill="var(--color-surface)" opacity=".82" d="M376 132Q307 145 356 150T305 180H220Q251 169 323 162T340 154Q284 147 376 132Z" />
      <path fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"
        d="M202 45q6-1 10 5 3-7 10-9m11-12q4 0 7 4 2-5 7-6m-75 33q4-1 7 3 3-5 7-6" />
    </svg>
  );
}

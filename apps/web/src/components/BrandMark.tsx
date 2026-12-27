/** The MoreHelm mark: a ship's wheel made of a hub and its computers. Same drawing as public/favicon.svg. */
export function BrandMark({ size }: { size: number }) {
  return (
    <svg viewBox="68 68 376 376" width={size} height={size} fill="currentColor" aria-hidden="true">
      <path fill="none" stroke="currentColor" strokeWidth="20" d="M256 118L256 394M375.5 187L136.5 325M375.5 325L136.5 187" />
      <circle cx="256" cy="256" r="138" fill="none" stroke="currentColor" strokeWidth="20" />
      <circle cx="256" cy="118" r="38" />
      <circle cx="375.5" cy="187" r="38" />
      <circle cx="375.5" cy="325" r="38" />
      <circle cx="256" cy="394" r="38" />
      <circle cx="136.5" cy="325" r="38" />
      <circle cx="136.5" cy="187" r="38" />
      <circle cx="256" cy="256" r="54" />
    </svg>
  )
}

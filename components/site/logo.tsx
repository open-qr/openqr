import { cn } from "@/lib/utils";

// Document-relative src: resolves under whatever directory the page is served
// from (Next at `/`, the static ZIP at any mount such as `/tools/qr/`).
const ALT = "OpenQR — open-source QR codes, free forever";

export function Logo({ className }: { className?: string }) {
  return (
    <div className={cn("flex justify-center", className)}>
      <img
        src="openqr-logo-stacked.svg"
        alt={ALT}
        width={220}
        height={138}
        fetchPriority="high"
        className="h-auto w-44 dark:hidden sm:w-52"
      />
      <img
        src="openqr-logo-stacked-dark.svg"
        alt={ALT}
        width={220}
        height={138}
        fetchPriority="high"
        className="hidden h-auto w-44 dark:block sm:w-52"
      />
    </div>
  );
}

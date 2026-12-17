import type { Metadata, Viewport } from "next";
import StudioApp from "@/embroidery/ui/StudioApp";

// /embroidery is a standalone tool: it does not use the portfolio design system,
// is not linked from the site, and is kept out of search engines.
export const metadata: Metadata = {
  title: "Embroidery Studio",
  description: "Turn photos and clip art into PES embroidery files for a Brother SE700.",
  robots: { index: false, follow: false, nocache: true, googleBot: { index: false, follow: false } },
  alternates: { canonical: "/embroidery" },
};

export const viewport: Viewport = {
  themeColor: "#ffffff",
};

export default function EmbroideryPage() {
  return <StudioApp />;
}

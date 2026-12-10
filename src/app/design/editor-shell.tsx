"use client";

import dynamic from "next/dynamic";
import type { LogoZone } from "@/lib/hub";
import type { DesignDocument } from "@/lib/design-document";
import type { DesignAssets } from "@/lib/flow";

// react-konva touches window at import time — client-only, no SSR.
const Editor = dynamic(() => import("./editor"), {
  ssr: false,
  loading: () => <p className="note">Loading the editor…</p>,
});

export default function EditorShell({
  bodyStyleId,
  side,
  messagePadding,
  boxImageUrl,
  logoZone,
  onSave,
  onAssets,
  onDirtyChange,
  initialDesign,
  initialAssets,
  startText,
  startFiles,
}: {
  bodyStyleId: string;
  side?: "front" | "inside";
  messagePadding?: { x: number; y: number } | null;
  boxImageUrl: string | null;
  logoZone: LogoZone | null;
  onSave?: (
    design: DesignDocument,
    preview: string,
    assets: DesignAssets,
  ) => void;
  onAssets?: (assets: DesignAssets, docJson: string) => void;
  // Optional: true while leaving the editor would lose work (so the host
  // can ask "Discard this design?" before navigating away).
  onDirtyChange?: (dirty: boolean) => void;
  initialDesign?: DesignDocument | null;
  initialAssets?: Partial<DesignAssets> | null;
  // A fresh label that starts with these words (no layout picker).
  startText?: string | null;
  // A fresh label that starts with these photos already on it.
  startFiles?: File[] | null;
}) {
  return (
    <Editor
      bodyStyleId={bodyStyleId}
      side={side}
      messagePadding={messagePadding}
      boxImageUrl={boxImageUrl}
      logoZone={logoZone}
      onSave={onSave}
      onAssets={onAssets}
      onDirtyChange={onDirtyChange}
      initialDesign={initialDesign}
      initialAssets={initialAssets}
      startText={startText}
      startFiles={startFiles}
    />
  );
}

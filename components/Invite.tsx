"use client";

// The code of the room, and everything needed to bring someone in: read it
// aloud, scan it, copy the link, or send it from the phone's own share sheet.

import { useEffect, useMemo, useRef, useState } from "react";
import { encode } from "uqr";
import { displayRoomCode } from "@/lib/roomCode";
import { askAppToInvite } from "@/lib/phone";

async function copy(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}
  // Fallback for non-secure contexts (e.g. LAN over HTTP) where the async
  // Clipboard API is unavailable.
  const area = document.createElement("textarea");
  area.value = text;
  area.style.position = "fixed";
  area.style.opacity = "0";
  // Inside the open dialog: everything outside it cannot take the focus.
  (document.querySelector("dialog[open]") ?? document.body).appendChild(area);
  area.select();
  try {
    return document.execCommand("copy");
  } finally {
    area.remove();
  }
}

const ShareIcon = ({ size = 15 }: { size?: number }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.9"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M12 15V3M8 7l4-4 4 4" />
    <path d="M6 11H5a2 2 0 00-2 2v6a2 2 0 002 2h14a2 2 0 002-2v-6a2 2 0 00-2-2h-1" />
  </svg>
);

/** The room code in the top bar. Opens the invitation. */
export function InviteChip({ roomId, onOpen }: { roomId: string; onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={`Invite people, room code ${displayRoomCode(roomId)}`}
      title="Invite people"
      className="flex h-10 items-center gap-2 rounded-[11px] border border-bandline bg-bandchip px-3 text-bandtext transition-colors duration-150 hover:bg-band2"
    >
      <span className="text-[11px] font-semibold uppercase tracking-[.06em] text-bandtext2 max-[420px]:hidden">
        Room
      </span>
      <span className="text-sm font-bold tracking-wide tabular-nums">
        {displayRoomCode(roomId)}
      </span>
      <span className="text-bandtext2">
        <ShareIcon />
      </span>
    </button>
  );
}

/** The free seat next to you while nobody else is there. */
export function InviteTile({ roomId, onOpen }: { roomId: string; onOpen: () => void }) {
  return (
    <div className="wl-tile flex flex-col items-center justify-center gap-2 overflow-hidden rounded-[14px] border-2 border-dashed border-strong bg-card p-3 text-center">
      <span className="text-[13px] font-medium text-text2">Invite with this code</span>
      <span className="select-all text-[28px] font-bold leading-none tracking-[.08em] text-ink">
        {displayRoomCode(roomId)}
      </span>
      <button
        type="button"
        onClick={() => {
          if (!askAppToInvite()) onOpen();
        }}
        className="wl-lift mt-1 flex h-11 items-center gap-2 rounded-full bg-ink px-5 text-sm font-semibold text-surface shadow-sm"
      >
        <ShareIcon />
        Share
      </button>
    </div>
  );
}

export function InviteDialog({ roomId, onClose }: { roomId: string; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [copied, setCopied] = useState<boolean | null>(null);
  const url = `${window.location.origin}/room/${encodeURIComponent(roomId)}`;
  const code = displayRoomCode(roomId);
  const copyResult = copied ? "Link copied" : "Copy failed. Use the code";
  const canShare = typeof navigator.share === "function";

  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  useEffect(() => {
    if (copied === null) return;
    const timer = window.setTimeout(() => setCopied(null), 2500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const qr = useMemo(() => {
    const { size, data } = encode(url, { ecc: "M", border: 3 });
    const path = data
      .map((row, y) => row.map((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : "")).join(""))
      .join("");
    return { size, path };
  }, [url]);

  return (
    <dialog
      ref={ref}
      onClose={onClose}
      onClick={(e) => {
        // The backdrop belongs to the dialog element itself.
        if (e.target === e.currentTarget) ref.current?.close();
      }}
      aria-label="Invite people"
      className="wl-invite rounded-[22px] border border-hairline bg-surface p-0 text-ink shadow-modal"
    >
      <div className="wl-invitebody">
        <div className="wl-invitecode text-center">
          <h2 className="text-[17px] font-bold">Invite to this room</h2>
          <p className="mt-3 select-all text-[42px] font-bold leading-none tracking-[.08em]">
            {code}
          </p>
          <p className="mt-2.5 text-[13px] leading-snug text-text2">
            They type this code, scan it, or open the link.
          </p>
        </div>
        <svg
          className="wl-inviteqr"
          role="img"
          aria-label="QR code to join this room"
          viewBox={`0 0 ${qr.size} ${qr.size}`}
          shapeRendering="crispEdges"
        >
          <path fill="#fff" d={`M0 0h${qr.size}v${qr.size}H0z`} />
          <path fill="#000" d={qr.path} />
        </svg>
        <div className="wl-inviteactions flex flex-col gap-2">
          {canShare && (
            <button
              type="button"
              className="wl-lift flex h-12 items-center justify-center gap-2 rounded-full bg-ink text-[15px] font-semibold text-surface"
              onClick={() => {
                navigator
                  .share({ text: `Join my study room on WeLockIn. Code ${code}.`, url })
                  .catch(() => {});
              }}
            >
              <ShareIcon />
              Share
            </button>
          )}
          <button
            type="button"
            className={`wl-lift h-12 rounded-full text-[15px] font-semibold ${
              canShare ? "border border-strong bg-surface text-ink" : "bg-ink text-surface"
            }`}
            onClick={async () => setCopied(await copy(url))}
          >
            {copied === null ? "Copy the link" : copyResult}
          </button>
          <span className="sr-only" role="status">
            {copied === null ? "" : copyResult}
          </span>
          <button
            type="button"
            className="h-11 text-sm font-semibold text-text2"
            onClick={() => ref.current?.close()}
          >
            Close
          </button>
        </div>
      </div>
    </dialog>
  );
}

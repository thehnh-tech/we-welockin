import { NextResponse } from "next/server";
import { activeBackendName } from "@/lib/store";

export function roomUnavailable(operation: "lookup" | "announce" | "leave") {
  // Raw driver errors and request URLs can contain credentials or room codes.
  // Keep enough context in Vercel logs to locate an outage without them.
  console.error("[rooms] service unavailable", {
    operation,
    backend: activeBackendName(),
    missingAuthSecret: process.env.NODE_ENV === "production" && !process.env.AUTH_SECRET,
  });
  return NextResponse.json(
    { error: "room_service_unavailable" },
    { status: 503, headers: { "Retry-After": "2", "Cache-Control": "no-store" } }
  );
}

import type { PiExtensionApi } from "../adapters/pi.ts";
import fleetPiViewport from "../adapters/pi-viewport.ts";

interface PiTurnExtensionApi extends PiExtensionApi {
  readonly on: PiExtensionApi["on"] &
    ((event: "cache_warming_decision", handler: () => { action: "stop" }) => void);
}

export default function fleetPiTurnExtension(pi: PiTurnExtensionApi): void {
  pi.on("cache_warming_decision", () => ({ action: "stop" }));
  fleetPiViewport(pi);
}

import { attachFleetPiAdapter, type PiExtensionApi } from "./pi.ts";

export default function fleetPiViewport(pi: PiExtensionApi): void {
  attachFleetPiAdapter(pi, { wakes: false });
}

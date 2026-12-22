import type { AttentionFirewallService } from "../attention-firewall.ts";
import type { ExternalShareApprovalBroker } from "../external-share/approval.ts";
import type { ExternalShareServiceApi } from "../external-share/index.ts";
import type { HostStoreWorkerService } from "../store.ts";
import type { TeamSharingService } from "../team-sharing/index.ts";

interface HostWaveServices {
	readonly externalShare?: ExternalShareServiceApi;
	readonly externalShareApprovalBroker?: ExternalShareApprovalBroker;
	readonly teamSharing?: TeamSharingService;
	readonly attentionFirewall?: AttentionFirewallService;
}

const hostWaveServicesByStore = new WeakMap<HostStoreWorkerService, HostWaveServices>();

export function registerHostWaveServices(
	store: HostStoreWorkerService,
	services: HostWaveServices,
): void {
	hostWaveServicesByStore.set(store, services);
}

export function getHostWaveServices(store: HostStoreWorkerService): HostWaveServices | undefined {
	return hostWaveServicesByStore.get(store);
}

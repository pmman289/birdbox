import { computed, type Ref } from "vue";
import type { AddressFamily, BgpChannel, Peer } from "@birdbox/contracts/inventory";
import { channelRequiresExtendedNextHop } from "./session-draft";

/** Automatic negotiation is a property of the transport. Mounting the shared
 * eBGP/iBGP editor or changing the remote address must not edit the channel. */
export function useChannelNextHop(channel: Ref<BgpChannel>, target: { peer: Peer; family: AddressFamily }) {
  const automatic = computed(() => channel.value.enabled && channelRequiresExtendedNextHop(target.peer, target.family));
  const enabled = computed({
    get: () => automatic.value || channel.value.extendedNextHop,
    set(value: boolean) {
      if (!automatic.value) channel.value.extendedNextHop = value;
    },
  });
  const required = computed({
    get: () => channel.value.requireExtendedNextHop,
    set(value: boolean) {
      // A user explicitly requiring the capability must also enable it in
      // saved iBGP channels, which are submitted without the eBGP serializer.
      if (value) channel.value.extendedNextHop = true;
      channel.value.requireExtendedNextHop = value;
    },
  });
  return { automatic, enabled, required };
}

import { type GattOffer, type InvalidPayload } from './radios';
import type { Advertisement } from './scanner';
import type { GatewayAdvertisementsAnswer, GatewayAnnounceAnswer } from '../types';
/** Advertisements of a supplier (supplier → gateway). */
export declare const GATEWAY_ADVERTISEMENTS = "gateway:advertisements";
/** What a gateway can do as a GATT client (supplier → gateway). */
export declare const GATEWAY_ANNOUNCE = "gateway:announce";
/** A GATT command (gateway → supplier). */
export declare const GATEWAY_GATT = "gateway:gatt";
/** The answer to a GATT command (supplier → gateway). */
export declare const GATEWAY_RESULT = "gateway:result";
/** A notification or indication (supplier → gateway). */
export declare const GATEWAY_NOTIFY = "gateway:notify";
/** A GATT link dropped (supplier → gateway). */
export declare const GATEWAY_DISCONNECTED = "gateway:disconnected";
/** A gateway that sent nothing for this long is offline. */
export declare const SUPPLIER_TIMEOUT_MS = 60000;
/** How often the gateways are checked for that. */
export declare const SUPPLIER_CHECK_MS = 5000;
/** A valid `gateway:advertisements` message. */
export interface ParsedGatewayAdvertisements {
    /** The id within the sending instance, e.g. "proxy-og". */
    gatewayId: string;
    advertisements: Advertisement[];
    /** Items skipped because they were invalid. */
    rejected: number;
}
/** What a message of a supplier led to. */
export interface SupplierDelivery {
    /** The answer for the supplier. */
    response: GatewayAdvertisementsAnswer;
    /** The full id of the gateway, for `BlePacket.radio`. Missing if the message was refused. */
    id?: string;
    advertisements: Advertisement[];
    /** The gateway was offline or unknown before this message. */
    cameOnline: boolean;
}
/** What a `gateway:announce` led to. */
export interface SupplierAnnouncement {
    /** The answer for the supplier. */
    response: GatewayAnnounceAnswer;
    /** The full id of the gateway. Missing if the message was refused. */
    id?: string;
    /** The gateway was offline or unknown before this message. */
    cameOnline: boolean;
    /** The gateway did not connect devices before this message. */
    newlyConnects: boolean;
}
/** A gateway as `getStatus` lists it. */
export interface GatewayInfo extends GattOffer {
    /** "<sender>:<gatewayId>", as in `BlePacket.radio`. */
    id: string;
    /** The instance that delivers the advertisements, e.g. "esphome.0". */
    sender: string;
    /** Its id within that instance, e.g. "proxy-og". */
    gatewayId: string;
    connected: boolean;
    /** When the last advertisement came. */
    lastAdvertisement?: number;
    /** Advertisements received since the adapter started. */
    advertisements: number;
    /** How many of them were skipped because another receiver delivered the same packet first. */
    duplicates: number;
    /** How many more connections it can open now, if it says so: others may use it as well. */
    freeConnections?: number;
}
/**
 * Whether a radio (see `BlePacket.radio`) is the gateway of a supplier.
 *
 * @param radio "local", the id of a remote radio or "<instance>:<gatewayId>"
 */
export declare function isSupplierId(radio: string): boolean;
/**
 * Validates a `gateway:advertisements` message. Invalid items are counted and
 * skipped; an invalid message as a whole is an error.
 *
 * @param payload the message as received
 */
export declare function parseGatewayAdvertisements(payload: unknown): ParsedGatewayAdvertisements | InvalidPayload;
/** Knows the gateways of all suppliers that sent something since the adapter started. */
export declare class SupplierRegistry {
    private readonly gateways;
    /** Whether a gateway is online: any, or any of one instance. */
    hasConnected(sender?: string): boolean;
    get(id: string): GatewayInfo | undefined;
    /**
     * A `gateway:advertisements` message.
     *
     * @param sender the sending instance, e.g. "esphome.0"
     * @param payload the message as received
     * @param now the current time
     */
    receive(sender: string, payload: unknown, now?: number): SupplierDelivery;
    /**
     * A `gateway:announce` message.
     *
     * @param sender the sending instance, e.g. "esphome.0"
     * @param payload the message as received
     * @param now the current time
     */
    announce(sender: string, payload: unknown, now?: number): SupplierAnnouncement;
    /**
     * The gateway a message about GATT is from, if it is online. The message is a sign of life.
     *
     * @param sender the sending instance, e.g. "esphome.0"
     * @param gatewayId its id within that instance
     * @param now the current time
     */
    senderOf(sender: string, gatewayId: unknown, now?: number): GatewayInfo | undefined;
    /** Counts a packet of a gateway that was skipped because another receiver delivered it first. */
    countDuplicate(id: string): void;
    /** Takes the gateways offline that sent nothing for too long, and returns them. */
    expire(now?: number): GatewayInfo[];
    /** Takes all gateways of an instance offline (it stopped), and returns them. */
    senderGone(sender: string): GatewayInfo[];
    /** The gateways as `getStatus` lists them. */
    info(): GatewayInfo[];
    private heardFrom;
    private disconnect;
}
/**
 * The part of an object id for a gateway: "esphome.0:proxy-og" → "esphome_0_proxy-og".
 * A "." would open another level in the object tree. Ids that could become alike
 * that way ("a.b" and "a_b") get a hash of the full id appended. The same rule as
 * in ioBroker.ble2, so a gateway has the same name in both.
 *
 * @param id full id of the gateway
 */
export declare function supplierObjectId(id: string): string;

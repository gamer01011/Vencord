/*
 * Vencord, a Discord client mod
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { findGroupChildrenByChildId, NavContextMenuPatchCallback } from "@api/ContextMenu";
import * as DataStore from "@api/DataStore";
import { addMessagePopoverButton, removeMessagePopoverButton } from "@api/MessagePopover";
import { definePluginSettings } from "@api/Settings";
import definePlugin, { OptionType } from "@utils/types";
import { Alerts, ChannelStore, FluxDispatcher, Menu } from "@webpack/common";
import type { Message } from "@vencord/discord-types";
import type React from "react";

// Combines a monitor ("local machine") with a trash-can badge, to make
// clear this deletes the message only on this PC, not for everyone.
// Colored red (Discord's own "danger" token) so it visually matches the
// native Delete icon.
function DeleteForMeIcon() {
    return (
        <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="var(--status-danger)"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
        >
            {/* monitor */}
            <rect x="1.5" y="3" width="15" height="11" rx="1.5" />
            <line x1="6" y1="17.5" x2="12" y2="17.5" />
            <line x1="9" y1="14" x2="9" y2="17.5" />

            {/* trash badge, bottom right */}
            <g transform="translate(11.2, 10.2) scale(0.62)">
                <path d="M3 6h18" />
                <path d="M19 6v13a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
                <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                <line x1="10" y1="11" x2="10" y2="16" />
                <line x1="14" y1="11" x2="14" y2="16" />
            </g>
        </svg>
    );
}

const DATA_STORE_KEY = "deleteformyself-hidden-messages";

const settings = definePluginSettings({
    confirmBeforeDelete: {
        type: OptionType.BOOLEAN,
        description: "Show a confirmation popup before deleting a message locally",
        default: true
    },
    showQuickDeleteButton: {
        type: OptionType.BOOLEAN,
        description: "Show a quick 'Delete for Me' icon in the message hover toolbar while holding Shift",
        default: false
    }
});

// Tracks whether Shift is currently held down, globally. Used to:
// 1) decide whether to show the quick-delete hover icon
// 2) bypass the confirmation popup, same as Discord's own Shift+Delete
let isShiftDown = false;

function onKeyDown(e: KeyboardEvent) {
    if (e.key === "Shift") isShiftDown = true;
}

function onKeyUp(e: KeyboardEvent) {
    if (e.key === "Shift") isShiftDown = false;
}

// Holds the IDs of all messages that have been hidden locally.
// Loaded from DataStore when the plugin starts, and saved again on
// every change so the messages stay hidden even after restarting
// Discord/Vencord.
let hiddenMessageIds = new Set<string>();
let pluginActive = false;

async function loadHidden() {
    hiddenMessageIds = new Set(await DataStore.get<string[]>(DATA_STORE_KEY) ?? []);
}

function saveHidden() {
    DataStore.set(DATA_STORE_KEY, [...hiddenMessageIds]);
}

function hideMessage(message: Message) {
    hiddenMessageIds.add(message.id);
    saveHidden();

    // Removes the message from the current view immediately, without
    // sending anything to Discord. This is the same Flux action type
    // Discord uses internally when a message disappears from the local
    // cache - here it's only dispatched locally.
    FluxDispatcher.dispatch({
        type: "MESSAGE_DELETE",
        channelId: message.channel_id,
        id: message.id,
        mlDeleted: true
    } as any);
}

// Entry point for both the context menu item and the hover toolbar
// button. Shows a confirmation popup unless the setting is disabled,
// or Shift is held (same shortcut Discord itself uses to skip its own
// delete confirmation).
function requestDelete(message: Message, bypassConfirm: boolean) {
    if (bypassConfirm || !settings.store.confirmBeforeDelete) {
        hideMessage(message);
        return;
    }

    Alerts.show({
        title: "Delete Message",
        body: "Are you sure you want to delete this message? This only removes it for you - it stays visible for everyone else.",
        confirmText: "Delete",
        cancelText: "Cancel",
        onConfirm: () => hideMessage(message)
    });
}

const messageCtxPatch: NavContextMenuPatchCallback = (children, props) => {
    // Important: "channel" is NOT provided as its own prop on this menu -
    // the channel_id is already part of "message" itself.
    const { message } = props as { message?: Message; };
    if (!message) return;

    const item = (
        <Menu.MenuItem
            id="vc-delete-for-myself"
            label="Delete for Me"
            color="danger"
            icon={DeleteForMeIcon}
            action={(e: React.MouseEvent) => requestDelete(message, e?.shiftKey ?? isShiftDown)}
        />
    );

    // Try to insert right after Discord's own "Delete Message" entry
    // (id "delete") so both options sit next to each other. If that
    // group can't be found (e.g. menu layout changed), fall back to
    // just appending at the end.
    const deleteGroup = findGroupChildrenByChildId("delete", children);
    if (deleteGroup) {
        const index = deleteGroup.findIndex(c => c?.props?.id === "delete");
        deleteGroup.splice(index + 1, 0, item);
    } else {
        children.push(item);
    }
};

export default definePlugin({
    name: "DeleteForMyself",
    description: "Hides messages from others (and yourself) only in your own client, similar to 'Delete for Me' on WhatsApp. The message is NOT deleted for anyone else, only hidden locally for you.",
    authors: [{ name: "Gamer01", id: 1253390692886118430n }],
    settings,

    contextMenus: {
        "message": messageCtxPatch
    },

    async start() {
        pluginActive = true;
        await loadHidden();

        document.addEventListener("keydown", onKeyDown);
        document.addEventListener("keyup", onKeyUp);

        addMessagePopoverButton(
            "vc-delete-for-myself",
            message => {
                if (!settings.store.showQuickDeleteButton || !isShiftDown) return null;

                const channel = ChannelStore.getChannel(message.channel_id);
                if (!channel) return null;

                return {
                    label: "Delete for Me",
                    icon: DeleteForMeIcon,
                    message,
                    channel,
                    onClick: () => requestDelete(message, true)
                };
            },
            DeleteForMeIcon
        );

        // Intercepts incoming Flux events BEFORE Discord's internal stores
        // process them. This prevents an already-hidden message from
        // reappearing when reloading the channel or on a repeated
        // MESSAGE_UPDATE.
        FluxDispatcher.addInterceptor(event => {
            if (!pluginActive || hiddenMessageIds.size === 0) return false;

            switch (event.type) {
                case "MESSAGE_CREATE":
                case "MESSAGE_UPDATE": {
                    const id = event.message?.id;
                    if (id && hiddenMessageIds.has(id)) return true; // discard event
                    break;
                }
                case "LOAD_MESSAGES_SUCCESS": {
                    if (Array.isArray(event.messages)) {
                        event.messages = event.messages.filter(
                            (m: Message) => !hiddenMessageIds.has(m.id)
                        );
                    }
                    break;
                }
            }

            return false;
        });
    },

    stop() {
        pluginActive = false;
        document.removeEventListener("keydown", onKeyDown);
        document.removeEventListener("keyup", onKeyUp);
        removeMessagePopoverButton("vc-delete-for-myself");
    }
});

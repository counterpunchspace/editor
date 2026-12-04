/**
 * CloudPlugin sharing / membership / ownership-transfer API.
 * Installed onto CloudPlugin.prototype from cloud-plugin.ts.
 */
import type { CloudAssetRole } from '../../cloud-adapter-support';
import {
    fetchCloudWebsiteJson,
    type CloudAssetInvitation,
    type CloudOwnershipTransfer,
    type CloudShareState
} from './cloud-plugin-support';

interface CloudPluginSharingHost {
    _websiteBaseUrl: string;
    _ensureCloudUser(options: { allowSignInPrompt: boolean }): Promise<unknown>;
    getCurrentAssetIdForSharing(): string | null;
    _resolveShareAssetId(assetId?: string): string;
    _cacheAssetRole(assetId: string, role?: CloudAssetRole | null): void;
}

async function requestShareApi<T = Record<string, unknown>>(
    plugin: CloudPluginSharingHost,
    pathSuffix: string,
    options: {
        assetId?: string;
        method?: string;
        body?: unknown;
        defaultError: string;
        rawErrorPrefix?: string;
    }
): Promise<{ assetId: string; data: T }> {
    const user = await plugin._ensureCloudUser({
        allowSignInPrompt: true
    });
    if (!user) {
        throw new Error('Authentication required');
    }
    const resolvedAssetId = plugin._resolveShareAssetId(options.assetId);
    const data = await fetchCloudWebsiteJson<T>(
        plugin._websiteBaseUrl,
        `/api/cloud/assets/${encodeURIComponent(resolvedAssetId)}${pathSuffix}`,
        options
    );
    return { assetId: resolvedAssetId, data };
}

export const cloudPluginSharingMethods = {
    _resolveShareAssetId(
        this: CloudPluginSharingHost,
        assetId?: string
    ): string {
        const resolvedAssetId = assetId || this.getCurrentAssetIdForSharing();
        if (!resolvedAssetId) {
            throw new Error('No cloud asset is currently open');
        }
        return resolvedAssetId;
    },

    async getShareState(
        this: CloudPluginSharingHost,
        assetId?: string
    ): Promise<CloudShareState> {
        const { assetId: resolvedAssetId, data: shareState } =
            await requestShareApi<CloudShareState>(this, '/members', {
                assetId,
                defaultError: 'Failed to load sharing settings',
                rawErrorPrefix: 'Failed to load sharing settings'
            });
        this._cacheAssetRole(resolvedAssetId, shareState.asset.role);
        return shareState;
    },

    async inviteUser(
        this: CloudPluginSharingHost,
        email: string,
        role: 'editor' | 'viewer',
        assetId?: string
    ): Promise<{
        invitation: CloudAssetInvitation;
        inviteUrl?: string;
    }> {
        const { data } = await requestShareApi<{
            invitation?: CloudAssetInvitation;
            inviteUrl?: string;
        }>(this, '/invitations', {
            assetId,
            method: 'POST',
            body: { email, role },
            defaultError: 'Failed to create invitation'
        });

        if (!data.invitation) {
            throw new Error('Invitation response missing invitation data');
        }

        return {
            invitation: data.invitation,
            ...(data.inviteUrl ? { inviteUrl: data.inviteUrl } : {})
        };
    },

    async createOwnershipTransfer(
        this: CloudPluginSharingHost,
        email: string,
        previousOwnerRole: 'editor' | 'viewer' | 'remove',
        assetId?: string
    ): Promise<{
        ownershipTransfer: CloudOwnershipTransfer;
        transferUrl?: string;
    }> {
        const { data } = await requestShareApi<{
            ownershipTransfer?: CloudOwnershipTransfer;
            transferUrl?: string;
        }>(this, '/ownership-transfer', {
            assetId,
            method: 'POST',
            body: { email, previousOwnerRole },
            defaultError: 'Failed to create ownership transfer'
        });

        if (!data.ownershipTransfer) {
            throw new Error(
                'Ownership transfer response missing transfer data'
            );
        }

        return {
            ownershipTransfer: data.ownershipTransfer,
            ...(data.transferUrl ? { transferUrl: data.transferUrl } : {})
        };
    },

    async cancelOwnershipTransfer(
        this: CloudPluginSharingHost,
        assetId?: string
    ): Promise<void> {
        await requestShareApi(this, '/ownership-transfer', {
            assetId,
            method: 'DELETE',
            body: {},
            defaultError: 'Failed to cancel ownership transfer'
        });
    },

    async revokeInvitation(
        this: CloudPluginSharingHost,
        invitationId: string,
        assetId?: string
    ): Promise<void> {
        await requestShareApi(
            this,
            `/invitations/${encodeURIComponent(invitationId)}`,
            {
                assetId,
                method: 'POST',
                defaultError: 'Failed to revoke invitation'
            }
        );
    },

    async updateMemberRole(
        this: CloudPluginSharingHost,
        userId: string,
        role: 'editor' | 'viewer',
        assetId?: string
    ): Promise<void> {
        await requestShareApi(this, `/members/${encodeURIComponent(userId)}`, {
            assetId,
            method: 'PATCH',
            body: { role },
            defaultError: 'Failed to update member role'
        });
    },

    async removeMember(
        this: CloudPluginSharingHost,
        userId: string,
        assetId?: string
    ): Promise<void> {
        const { data } = await requestShareApi<{
            accessChange?: { state?: string; warning?: string };
        }>(this, `/members/${encodeURIComponent(userId)}`, {
            assetId,
            method: 'DELETE',
            body: {},
            defaultError: 'Failed to remove member'
        });
        if (data.accessChange?.state && data.accessChange.state !== 'applied') {
            console.warn(
                data.accessChange.warning ||
                    'Member removed, but room access revocation is still pending'
            );
        }
    }
};

import type { PushProviderConfig } from "@hudson/hub";

interface PushEnv {
	readonly PUSH_VAPID_PUBLIC_KEY?: string;
	readonly PUSH_VAPID_PRIVATE_KEY?: string;
	readonly PUSH_VAPID_SUBJECT?: string;
	readonly WEBPUSH_TEST_ORIGIN?: string;
	readonly APNS_TEAM_ID?: string;
	readonly APNS_KEY_ID?: string;
	readonly APNS_PRIVATE_KEY?: string;
	readonly APNS_TOPIC?: string;
	readonly APNS_ORIGIN?: string;
	readonly FCM_PROJECT_ID?: string;
	readonly FCM_CLIENT_EMAIL?: string;
	readonly FCM_PRIVATE_KEY?: string;
	readonly FCM_TOKEN_URI?: string;
	readonly FCM_ORIGIN?: string;
}

export function nonEmptySecret(value: string | undefined): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function parseLoopbackTestOrigin(value: string | undefined): string | undefined {
	const trimmed = nonEmptySecret(value);
	if (!trimmed || !URL.canParse(trimmed)) return undefined;
	const url = new URL(trimmed);
	if (
		url.protocol !== "http:" ||
		url.username !== "" ||
		url.password !== "" ||
		(url.hostname !== "127.0.0.1" && url.hostname !== "localhost") ||
		url.port === "" ||
		url.pathname !== "/" ||
		url.search !== "" ||
		url.hash !== ""
	) {
		return undefined;
	}
	return url.origin;
}

export function pushProvidersFromEnv(env: PushEnv): PushProviderConfig {
	const vapidPublicKey = nonEmptySecret(env.PUSH_VAPID_PUBLIC_KEY);
	const vapidPrivateKey = nonEmptySecret(env.PUSH_VAPID_PRIVATE_KEY);
	const vapidSubject = nonEmptySecret(env.PUSH_VAPID_SUBJECT);
	const webPushTestOrigin = parseLoopbackTestOrigin(env.WEBPUSH_TEST_ORIGIN);
	const apnsTeamId = nonEmptySecret(env.APNS_TEAM_ID);
	const apnsKeyId = nonEmptySecret(env.APNS_KEY_ID);
	const apnsPrivateKey = nonEmptySecret(env.APNS_PRIVATE_KEY);
	const apnsTopic = nonEmptySecret(env.APNS_TOPIC);
	const apnsOrigin = nonEmptySecret(env.APNS_ORIGIN);
	const fcmProjectId = nonEmptySecret(env.FCM_PROJECT_ID);
	const fcmClientEmail = nonEmptySecret(env.FCM_CLIENT_EMAIL);
	const fcmPrivateKey = nonEmptySecret(env.FCM_PRIVATE_KEY);
	const fcmTokenUri = nonEmptySecret(env.FCM_TOKEN_URI);
	const fcmOrigin = nonEmptySecret(env.FCM_ORIGIN);
	return {
		...(vapidPublicKey && vapidPrivateKey && vapidSubject
			? {
					webPush: {
						vapidPublicKey,
						vapidPrivateKey,
						subject: vapidSubject,
					},
				}
			: {}),
		...(webPushTestOrigin ? { endpointPolicy: { allowedTestOrigins: [webPushTestOrigin] } } : {}),
		...(apnsTeamId && apnsKeyId && apnsPrivateKey && apnsTopic
			? {
					apns: {
						teamId: apnsTeamId,
						keyId: apnsKeyId,
						privateKeyPem: apnsPrivateKey,
						topic: apnsTopic,
						...(apnsOrigin ? { origin: apnsOrigin } : {}),
					},
				}
			: {}),
		...(fcmProjectId && fcmClientEmail && fcmPrivateKey
			? {
					fcm: {
						projectId: fcmProjectId,
						clientEmail: fcmClientEmail,
						privateKeyPem: fcmPrivateKey,
						...(fcmTokenUri ? { tokenUri: fcmTokenUri } : {}),
						...(fcmOrigin ? { origin: fcmOrigin } : {}),
					},
				}
			: {}),
	};
}

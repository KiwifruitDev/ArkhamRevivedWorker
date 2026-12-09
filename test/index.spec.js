import { env, createExecutionContext, waitOnExecutionContext, SELF, fetchMock } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src";

const BASE = "http://arkhamrevived.kiwifruitdev.com";
const PROFILE_UUID = "ps3_KiwifruitDev_e929e446-b66e-4255-8ca4-c3f0bd3711aa";

/** Every POST the worker makes to the bot webhook, reset before each test. */
const webhookCalls = [];
let webhookMockInstalled = false;

afterEach(() => {
	vi.restoreAllMocks();
});

function headerValue(headers, name) {
	if (!headers) return undefined;
	const entries = Array.isArray(headers) ? headers : Object.entries(headers);
	const match = entries.find(([key]) => String(key).toLowerCase() === name);
	return match ? match[1] : undefined;
}

function installWebhookMock() {
	if (webhookMockInstalled) return;
	webhookMockInstalled = true;
	const url = new URL(env.WEBHOOK_URL);
	fetchMock
		.get(url.origin)
		.intercept({ path: url.pathname, method: "POST" })
		.reply((options) => {
			webhookCalls.push({
				body: JSON.parse(options.body),
				secret: headerValue(options.headers, "x-webhook-secret")
			});
			return { statusCode: 202, data: { ok: true } };
		})
		.persist();
}

function createTicket(username) {
	const offset = 0x54;
	const bytes = new Uint8Array(offset + username.length + 1);
	bytes.set(new TextEncoder().encode(username), offset);
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
}

function ticketBody(username) {
	return new URLSearchParams({
		grant_type: "http://ns.fireteam.net/oauth2/grant-type/psn",
		ticket: createTicket(username)
	}).toString();
}

function profileBody(overrides = {}) {
	return JSON.stringify({
		data: {
			MobileUnlock_Earth2DarkKnightAlt: true,
			AccountXP: 0,
			AccountXPLevel: 28,
			LastModified: "2030.08.07-20.35.13",
			...overrides
		}
	});
}

async function fetchWorker(request, workerEnv = env) {
	const ctx = createExecutionContext();
	const response = await worker.fetch(request, workerEnv, ctx);
	await waitOnExecutionContext(ctx);
	return response;
}

function putProfile(body) {
	return fetchWorker(
		new Request(`${BASE}/users/${PROFILE_UUID}/profile/private`, {
			method: "PUT",
			body
		})
	);
}

describe("ArkhamRevivedWorker", () => {
	beforeEach(() => {
		fetchMock.activate();
		fetchMock.disableNetConnect();
		installWebhookMock();
		webhookCalls.length = 0;
	});

	it("redirects the bare domain to the project page", async () => {
		const response = await fetchWorker(new Request(`${BASE}/`));
		expect(response.status).toBe(301);
		expect(response.headers.get("location")).toBe("https://kiwifruitdev.com/arkhamrevived/");
	});

	it("still serves the motd through the SELF integration harness", async () => {
		const response = await SELF.fetch(`${BASE}/motd`);
		expect(response.status).toBe(200);
	});

	it("serves the motd from assets", async () => {
		const response = await fetchWorker(new Request(`${BASE}/motd`));
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toContain("application/json");
		const text = await response.text();
		expect(() => JSON.parse(text)).not.toThrow();
	});

	it("transforms the MOTD and netvars only while the event is active", async () => {
		const start = Number(env.EVENT_START_TIMESTAMP);
		const end = Number(env.EVENT_END_TIMESTAMP);
		const oneOffEnv = { ...env, RECURRING_EVENT_ENABLED: "false" };
		const dateNow = vi.spyOn(Date, "now");
		dateNow.mockReturnValue((start - 1) * 1000);
		const beforeStartMotd = await (await fetchWorker(new Request(`${BASE}/motd`), oneOffEnv)).json();
		const beforeStartNetvars = await (await fetchWorker(new Request(`${BASE}/files/netvars.dat`), oneOffEnv)).json();
		const originalNetvars = atob(beforeStartNetvars.data);

		dateNow.mockReturnValue(start * 1000);
		const activeMotd = await (await fetchWorker(new Request(`${BASE}/motd`), oneOffEnv)).json();
		expect(activeMotd.items.map((entry) => entry.title)).toEqual(
			beforeStartMotd.items.map((entry) => `${env.EVENT_PREFIX} ${entry.title}`)
		);

		const activeNetvars = await (await fetchWorker(new Request(`${BASE}/files/netvars.dat`), oneOffEnv)).json();
		const decodedNetvars = atob(activeNetvars.data);
		const rewardValues = (content) =>
			[...content.matchAll(/^ExperienceRewards(?:\[\d+\])?=(-?\d+(?:\.\d+)?)$/gm)].map((match) => Number(match[1]));
		expect(rewardValues(decodedNetvars)).toEqual(
			rewardValues(originalNetvars).map((value) => value * Number(env.EVENT_XP_MULTIPLIER))
		);

		dateNow.mockReturnValue(end * 1000);
		const endedMotd = await (await fetchWorker(new Request(`${BASE}/motd`), oneOffEnv)).json();
		expect(endedMotd.items[0].title).toBe(beforeStartMotd.items[0].title);
		const endedNetvars = await (await fetchWorker(new Request(`${BASE}/files/netvars.dat`), oneOffEnv)).json();
		expect(atob(endedNetvars.data)).toBe(originalNetvars);
	});

	it("applies recurring event XP and MOTD changes using UTC cron boundaries", async () => {
		const recurringEnv = {
			...env,
			RECURRING_EVENT_ENABLED: "true",
			RECURRING_EVENT_XP_MULTIPLIER: "2",
			RECURRING_EVENT_PREFIX: "[DOUBLE XP WEEKEND!]",
			RECURRING_EVENT_START_CRON: "0 8 * * 5",
			RECURRING_EVENT_END_CRON: "0 8 * * 1"
		};
		const start = Date.parse("2026-03-06T08:00:00.000Z");
		const end = Date.parse("2026-03-09T08:00:00.000Z");
		const dateNow = vi.spyOn(Date, "now");

		dateNow.mockReturnValue(start - 1);
		const beforeMotd = await (await fetchWorker(new Request(`${BASE}/motd`), recurringEnv)).json();
		const beforeNetvars = await (await fetchWorker(new Request(`${BASE}/files/netvars.dat`), recurringEnv)).json();
		const originalNetvars = atob(beforeNetvars.data);

		dateNow.mockReturnValue(start);
		const activeMotd = await (await fetchWorker(new Request(`${BASE}/motd`), recurringEnv)).json();
		expect(activeMotd.items.map((entry) => entry.title)).toEqual(
			beforeMotd.items.map((entry) => `${recurringEnv.RECURRING_EVENT_PREFIX} ${entry.title}`)
		);

		const activeNetvars = await (await fetchWorker(new Request(`${BASE}/files/netvars.dat`), recurringEnv)).json();
		const rewardValues = (content) =>
			[...content.matchAll(/^ExperienceRewards(?:\[\d+\])?=(-?\d+(?:\.\d+)?)$/gm)].map((match) => Number(match[1]));
		expect(rewardValues(atob(activeNetvars.data))).toEqual(rewardValues(originalNetvars).map((value) => value * 2));

		dateNow.mockReturnValue(Date.parse("2026-03-08T08:00:00.000Z"));
		const duringDstTransition = await (await fetchWorker(new Request(`${BASE}/motd`), recurringEnv)).json();
		expect(duringDstTransition.items[0].title).toContain(recurringEnv.RECURRING_EVENT_PREFIX);

		dateNow.mockReturnValue(end);
		const endedMotd = await (await fetchWorker(new Request(`${BASE}/motd`), recurringEnv)).json();
		expect(endedMotd.items[0].title).toBe(beforeMotd.items[0].title);
		const endedNetvars = await (await fetchWorker(new Request(`${BASE}/files/netvars.dat`), recurringEnv)).json();
		expect(atob(endedNetvars.data)).toBe(originalNetvars);
	});

	it("returns a default profile for unknown players", async () => {
		const response = await fetchWorker(new Request(`${BASE}/users/${PROFILE_UUID}/profile/private`));
		expect(response.status).toBe(200);
		const profile = await response.json();
		expect(profile.data.MobileUnlock_Earth2DarkKnightAlt).toBe(true);
	});

	it("issues a deterministic token and reports the login to the bot", async () => {
		const response = await fetchWorker(
			new Request(`${BASE}/auth/token`, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: ticketBody("KiwifruitDev")
			})
		);

		expect(response.status).toBe(200);
		const token = await response.json();
		expect(token.token_type).toBe("bearer");
		expect(token.access_token).toMatch(/^ps3_KiwifruitDev_[0-9a-f-]{36}$/);

		expect(webhookCalls).toHaveLength(1);
		expect(webhookCalls[0].secret).toBe(env.WEBHOOK_SECRET);
		expect(webhookCalls[0].body).toMatchObject({
			type: "player_login",
			platform: "ps3",
			username: "KiwifruitDev",
			uuid: token.access_token
		});
		expect(Date.parse(webhookCalls[0].body.timestamp)).not.toBeNaN();
	});

	it("refuses banned ps3 logins without notifying the bot", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		const response = await fetchWorker(
			new Request(`${BASE}/auth/token`, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: ticketBody("bAnNeD_uSeR")
			})
		);

		expect(response.status).toBe(403);
		expect(await response.json()).toEqual({ error: "access_denied" });
		expect(webhookCalls).toHaveLength(0);
		expect(warn.mock.calls.flat().join(" ")).toContain("username=bAnNeD_uSeR");
	});

	it("still allows ps3 logins whose name only resembles a banned one", async () => {
		const response = await fetchWorker(
			new Request(`${BASE}/auth/token`, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: ticketBody("Other_Banned_2")
			})
		);

		expect(response.status).toBe(200);
		expect(webhookCalls).toHaveLength(1);
	});

	it("does not report xbox logins", async () => {
		const response = await fetchWorker(
			new Request(`${BASE}/auth/token`, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: "grant_type=xbox"
			})
		);
		expect(response.status).toBe(200);
		expect(webhookCalls).toHaveLength(0);
	});

	it("reports every successful profile write without inventing a profile diff", async () => {
		const response = await putProfile(profileBody({ AccountXP: 100 }));
		expect(response.status).toBe(204);
		expect(await env.PROFILES.get(PROFILE_UUID)).toContain('"AccountXP":100');
		expect(webhookCalls).toHaveLength(1);
		expect(webhookCalls[0].body).toMatchObject({
			type: "profile_write",
			platform: "ps3",
			username: "KiwifruitDev",
			uuid: PROFILE_UUID
		});
	});

	it("resets XP progress below level 28 while preserving progress at level 28", async () => {
		const response = await putProfile(
			profileBody({
				AccountXP: 120,
				AccountXPLevel: 27,
				AccountXPForPrevUpgrade: 100,
				AccountXPForNextUpgrade: 1500,
				jokerXP: 240,
				jokerXPLevel: 27,
				jokerXPForPrevUpgrade: 200,
				jokerXPForNextUpgrade: 2500,
				baneXP: 360,
				baneXPLevel: 27,
				baneXPForPrevUpgrade: 300,
				baneXPForNextUpgrade: 3500
			})
		);
		expect(response.status).toBe(204);
		let savedProfile = JSON.parse(await env.PROFILES.get(PROFILE_UUID));
		expect(savedProfile.data).toMatchObject({
			AccountXP: 0,
			AccountXPForPrevUpgrade: 0,
			AccountXPForNextUpgrade: 1000,
			jokerXP: 0,
			jokerXPForPrevUpgrade: 0,
			jokerXPForNextUpgrade: 1000,
			baneXP: 0,
			baneXPForPrevUpgrade: 0,
			baneXPForNextUpgrade: 1000
		});

		await putProfile(
			profileBody({
				AccountXP: 120,
				AccountXPLevel: 28,
				AccountXPForPrevUpgrade: 100,
				AccountXPForNextUpgrade: 1500,
				jokerXP: 240,
				jokerXPLevel: 28,
				jokerXPForPrevUpgrade: 200,
				jokerXPForNextUpgrade: 2500,
				baneXP: 360,
				baneXPLevel: 28,
				baneXPForPrevUpgrade: 300,
				baneXPForNextUpgrade: 3500
			})
		);
		savedProfile = JSON.parse(await env.PROFILES.get(PROFILE_UUID));
		expect(savedProfile.data).toMatchObject({
			AccountXP: 120,
			AccountXPForPrevUpgrade: 100,
			AccountXPForNextUpgrade: 1500,
			jokerXP: 240,
			jokerXPForPrevUpgrade: 200,
			jokerXPForNextUpgrade: 2500,
			baneXP: 360,
			baneXPForPrevUpgrade: 300,
			baneXPForNextUpgrade: 3500
		});
	});

	it("checks each XP type against its own level", async () => {
		await putProfile(
			profileBody({
				AccountXP: 120,
				AccountXPLevel: 27,
				AccountXPForPrevUpgrade: 100,
				AccountXPForNextUpgrade: 1500,
				jokerXP: 240,
				jokerXPLevel: 28,
				jokerXPForPrevUpgrade: 200,
				jokerXPForNextUpgrade: 2500,
				baneXP: 360,
				baneXPLevel: 29,
				baneXPForPrevUpgrade: 300,
				baneXPForNextUpgrade: 3500
			})
		);

		const profile = JSON.parse(await env.PROFILES.get(PROFILE_UUID));
		expect(profile.data).toMatchObject({
			AccountXP: 0,
			AccountXPForPrevUpgrade: 0,
			AccountXPForNextUpgrade: 1000,
			jokerXP: 240,
			jokerXPForPrevUpgrade: 200,
			jokerXPForNextUpgrade: 2500,
			baneXP: 360,
			baneXPForPrevUpgrade: 300,
			baneXPForNextUpgrade: 3500
		});
	});

	it("sends profile data with LastModified one year in the future", async () => {
		const storedLastModified = "2030.08.07-20.35.13";
		await env.PROFILES.put(PROFILE_UUID, profileBody({ LastModified: storedLastModified }));
		const beforeRequest = new Date();

		const response = await fetchWorker(new Request(`${BASE}/users/${PROFILE_UUID}/profile/private`));
		const profile = await response.json();

		expect(profile.data.LastModified).toMatch(/^\d{4}\.\d{2}\.\d{2}-\d{2}\.\d{2}\.\d{2}$/);
		const [date, time] = profile.data.LastModified.split("-");
		const returnedTimestamp = Date.parse(`${date.replaceAll(".", "-")}T${time.replaceAll(".", ":")}Z`);
		const expectedTimestamp = new Date(beforeRequest);
		expectedTimestamp.setUTCFullYear(expectedTimestamp.getUTCFullYear() + 1);
		expect(returnedTimestamp).toBeGreaterThanOrEqual(expectedTimestamp.getTime() - 5000);
		expect(returnedTimestamp).toBeLessThan(expectedTimestamp.getTime() + 5000);
		expect(await env.PROFILES.get(PROFILE_UUID)).toContain(`"LastModified":"${storedLastModified}"`);
	});

	it("reports a before/after diff on profile writes", async () => {
		await env.PROFILES.put(PROFILE_UUID, profileBody({ AccountXP: 100, AccountXPLevel: 28 }));

		const response = await putProfile(profileBody({ AccountXP: 160, AccountXPLevel: 29 }));

		expect(response.status).toBe(204);
		expect(webhookCalls).toHaveLength(2);
		const profileWrite = webhookCalls.find((call) => call.body.type === "profile_write");
		const profileUpdate = webhookCalls.find((call) => call.body.type === "profile_update");
		expect(profileWrite?.secret).toBe(env.WEBHOOK_SECRET);
		expect(profileUpdate?.secret).toBe(env.WEBHOOK_SECRET);
		expect(profileUpdate?.body).toMatchObject({
			type: "profile_update",
			username: "KiwifruitDev",
			platform: "ps3",
			uuid: PROFILE_UUID
		});
		expect(profileUpdate?.body.changes).toContainEqual({ path: "data.AccountXP", before: 100, after: 160 });
		expect(profileUpdate?.body.changes).toContainEqual({ path: "data.AccountXPLevel", before: 28, after: 29 });
		expect(profileUpdate?.body.changes).toHaveLength(2);
	});

	it("never reports the LastModified field", async () => {
		await env.PROFILES.put(PROFILE_UUID, profileBody({ LastModified: "2030.08.07-20.35.13" }));

		await putProfile(profileBody({ LastModified: "2030.08.08-11.00.00" }));

		expect(webhookCalls).toHaveLength(1);
		expect(webhookCalls[0].body.type).toBe("profile_write");
	});

	it("skips uninitialized and oversized profile writes", async () => {
		await env.PROFILES.put(PROFILE_UUID, profileBody({ AccountXP: 5 }));

		const uninitialized = await putProfile(JSON.stringify({ data: { AccountXP: 6 } }));
		expect(uninitialized.status).toBe(204);

		const oversized = await putProfile(profileBody({ Padding: "x".repeat(46_000) }));
		expect(oversized.status).toBe(204);

		expect(webhookCalls).toHaveLength(0);
		expect(await env.PROFILES.get(PROFILE_UUID)).toContain('"AccountXP":5');
	});

	it("rejects unsupported methods", async () => {
		const response = await fetchWorker(new Request(`${BASE}/motd`, { method: "DELETE" }));
		expect(response.status).toBe(405);
	});
});
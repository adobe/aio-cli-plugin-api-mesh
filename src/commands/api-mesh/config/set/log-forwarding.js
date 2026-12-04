/*
Copyright 2021 Adobe. All rights reserved.
This file is licensed to you under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License. You may obtain a copy
of the License at http://www.apache.org/licenses/LICENSE-2.0
Unless required by applicable law or agreed to in writing, software distributed under
the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
OF ANY KIND, either express or implied. See the License for the specific language
governing permissions and limitations under the License.
*/

const { Command } = require('@oclif/core');
const {
	initSdk,
	initRequestId,
	promptConfirm,
	promptSelect,
	promptInput,
	promptInputSecret,
} = require('../../../../helpers');
const logger = require('../../../../classes/logger');
const {
	ignoreCacheFlag,
	autoConfirmActionFlag,
	jsonFlag,
	destinations,
	LogForwardingKeys,
	encryptSecrets,
} = require('../../../../utils');
const {
	setLogForwarding,
	getMeshId,
	getPublicEncryptionKey,
} = require('../../../../lib/smsClient');
const { BlockList, isIP } = require('net');

const OTEL_PROTOCOL = 'http/protobuf';
const ENTRA_SCOPE = 'https://monitor.azure.com/.default';
const OTEL_AUTH_CHOICES = {
	'Static headers': 'staticHeaders',
	'Microsoft Entra client credentials': 'entra',
};
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const RESERVED_HEADERS = new Set([
	'connection',
	'content-length',
	'content-type',
	'host',
	'transfer-encoding',
]);
const ENTRA_TENANT_PATTERN = /^(?:[0-9A-Fa-f]{8}-(?:[0-9A-Fa-f]{4}-){3}[0-9A-Fa-f]{12}|(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)$/;
const ENTRA_CLIENT_ID_PATTERN = /^[0-9A-Fa-f]{8}-(?:[0-9A-Fa-f]{4}-){3}[0-9A-Fa-f]{12}$/;
const NON_PUBLIC_IPV4 = new BlockList();
const NON_PUBLIC_IPV6 = new BlockList();
const NON_PUBLIC_IPV4_RANGES = [
	['0.0.0.0', 8],
	['10.0.0.0', 8],
	['100.64.0.0', 10],
	['127.0.0.0', 8],
	['169.254.0.0', 16],
	['172.16.0.0', 12],
	['192.0.0.0', 24],
	['192.0.2.0', 24],
	['192.168.0.0', 16],
	['198.18.0.0', 15],
	['198.51.100.0', 24],
	['203.0.113.0', 24],
	['224.0.0.0', 4],
	['240.0.0.0', 4],
];
NON_PUBLIC_IPV4_RANGES.forEach(([address, prefix]) => {
	NON_PUBLIC_IPV4.addSubnet(address, prefix, 'ipv4');
	NON_PUBLIC_IPV6.addSubnet(`::ffff:${address}`, 96 + prefix, 'ipv6');
});
[
	['::', 128],
	['::1', 128],
	['100::', 64],
	['2001:db8::', 32],
	['fc00::', 7],
	['fe80::', 10],
	['ff00::', 8],
].forEach(([address, prefix]) => NON_PUBLIC_IPV6.addSubnet(address, prefix, 'ipv6'));
const hasControlCharacters = value =>
	[...value].some(character => {
		const codePoint = character.codePointAt(0);
		return codePoint <= 31 || codePoint === 127;
	});
const getRawAuthorityParts = endpoint => {
	const authorityMatch = /^https:\/\/([^/?#]*)/i.exec(endpoint);
	const authority = authorityMatch?.[1];
	if (!authority || authority.startsWith('/') || authority.includes('@')) {
		return null;
	}

	const authorityParts = authority.startsWith('[')
		? /^(\[[^\]]+\])(?::(.*))?$/.exec(authority)
		: /^([^:]+)(?::(.*))?$/.exec(authority);
	if (!authorityParts) {
		return null;
	}

	const hostname = authorityParts[1];
	const port = authorityParts[2];
	if (port !== undefined && (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535)) {
		return null;
	}

	return { hostname, port };
};
const isCanonicalIpv4 = hostname =>
	isIP(hostname) === 4 &&
	hostname.split('.').length === 4 &&
	hostname.split('.').every(octet => String(Number(octet)) === octet && Number(octet) <= 255);
const isLegacyIpv4Like = hostname =>
	/^(?:(?:0[xX][0-9A-Fa-f]+)|(?:\d+))(?:\.(?:(?:0[xX][0-9A-Fa-f]+)|(?:\d+)))*$/.test(hostname);
const isValidHostname = hostname => {
	const normalizedHostname =
		hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
	const ipVersion = isIP(normalizedHostname);
	if (ipVersion) {
		return ipVersion === 4
			? isCanonicalIpv4(normalizedHostname) && !NON_PUBLIC_IPV4.check(normalizedHostname, 'ipv4')
			: !NON_PUBLIC_IPV6.check(normalizedHostname, 'ipv6');
	}

	const dnsHostname = normalizedHostname.endsWith('.')
		? normalizedHostname.slice(0, -1)
		: normalizedHostname;
	const labels = dnsHostname.split('.');
	return (
		dnsHostname.toLowerCase() !== 'localhost' &&
		dnsHostname.length <= 253 &&
		labels.length >= 2 &&
		labels.every(label => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label))
	);
};

class SetLogForwardingCommand extends Command {
	static flags = {
		ignoreCache: ignoreCacheFlag,
		autoConfirmAction: autoConfirmActionFlag,
		json: jsonFlag,
	};

	static enableJsonFlag = true;

	static usage = 'api-mesh:config:set:log-forwarding';

	async run() {
		await initRequestId();

		logger.info(`RequestId: ${global.requestId}`);

		const { flags } = await this.parse(SetLogForwardingCommand);

		const ignoreCache = await flags.ignoreCache;
		const autoConfirmAction = await flags.autoConfirmAction;

		let destinationConfig;
		try {
			destinationConfig = await this.inputAndValidateConfigs(destinations);
		} catch (error) {
			this.error(error.message);
			return;
		}
		const { imsOrgCode, projectId, workspaceId, workspaceName } = await initSdk({
			ignoreCache,
		});

		let meshId = null;

		try {
			meshId = await getMeshId(imsOrgCode, projectId, workspaceId, workspaceName);
		} catch (err) {
			this.log(err.message);
			this.error(
				`Unable to get mesh ID. Check the details and try again. RequestId: ${global.requestId}`,
			);
		}

		// mesh could not be found
		if (!meshId) {
			this.error(
				`Unable to get meshId. No mesh found for Org(${imsOrgCode}) -> Project(${projectId}) -> Workspace(${workspaceId}). Check the details and try again.`,
			);
		}

		let shouldContinue = true;

		if (!autoConfirmAction) {
			shouldContinue = await promptConfirm(
				`Are you sure you want to set log forwarding to ${destinationConfig.destination}?`,
			);
		}

		if (shouldContinue) {
			try {
				// Get publicKey for encryption
				const publicKey = await getPublicEncryptionKey(imsOrgCode);
				if (!publicKey) {
					this.error(
						`Unable to set log forwarding details. Unable to get public key. Try again. RequestId: ${global.requestId}`,
					);
				}
				destinationConfig = await this.encryptDestinationSecrets(destinationConfig, publicKey);
				const response = await setLogForwarding(
					imsOrgCode,
					projectId,
					workspaceId,
					meshId,
					destinationConfig,
				);
				if (response && response.result) {
					this.log(`Log forwarding set successfully for ${meshId}`);
					return { destinationConfig, imsOrgCode, projectId, workspaceId, workspaceName };
				} else {
					this.error(
						`Unable to set log forwarding details. Try again. RequestId: ${global.requestId}`,
					);
					return;
				}
			} catch (error) {
				this.log(error.message);
				this.error(
					`Failed to set log forwarding details. Try again. RequestId: ${global.requestId}`,
				);
			}
		} else {
			this.log('log-forwarding cancelled');
			return 'set-log-forwarding cancelled';
		}
	}

	async inputAndValidateConfigs(destinations) {
		// Prompt for destination
		const destinationKey = await promptSelect(
			'Select log forwarding destination:',
			Object.keys(destinations),
		);
		if (!destinationKey) {
			throw new Error('Destination is required');
		}

		const destinationConfig = destinations[destinationKey];
		if (destinationConfig.name === 'otel') {
			return this.inputAndValidateOtelConfig();
		}
		const inputs = {};

		// For each input defined in the destination config, prompt and validate
		for (const inputConfig of destinationConfig.inputs) {
			// Prompt for input value (regular or secret based on config)
			const promptFn = inputConfig.isSecret ? promptInputSecret : promptInput;
			const value = await promptFn(inputConfig.promptMessage);

			// Validate the input
			if (inputConfig.validate) {
				inputConfig.validate(value);
			}

			// Store the validated input
			inputs[inputConfig.name] = value;
		}

		return {
			destination: destinationConfig.name,
			config: inputs,
		};
	}

	async inputAndValidateOtelConfig() {
		const endpoint = await promptInput('Enter OTLP HTTPS endpoint:');
		this.validateOtelEndpoint(endpoint);

		const authChoice = await promptSelect(
			'Select OTLP authentication type:',
			Object.keys(OTEL_AUTH_CHOICES),
		);
		const authType = OTEL_AUTH_CHOICES[authChoice];
		if (!authType) {
			throw new Error('OTLP authentication type is required');
		}

		const auth =
			authType === 'staticHeaders'
				? await this.inputAndValidateStaticHeaders()
				: await this.inputAndValidateEntra();

		return {
			destination: 'otel',
			config: {
				endpoint,
				protocol: OTEL_PROTOCOL,
				auth,
			},
		};
	}

	async inputAndValidateStaticHeaders() {
		const headers = [];
		const headerNames = new Set();
		let addAnother = true;

		while (addAnother) {
			const name = await promptInput('Enter static header name:');
			const normalizedName = this.validateStaticHeaderName(name, headerNames);
			const value = await promptInputSecret(`Enter value for ${name}:`);
			if (!value || hasControlCharacters(value)) {
				throw new Error('Static header value is required and must not contain control characters');
			}
			headers.push({ name, value });
			headerNames.add(normalizedName);
			addAnother = await promptConfirm('Add another static header?');
		}

		return { type: 'staticHeaders', headers };
	}

	async inputAndValidateEntra() {
		const tenantId = await promptInput('Enter Microsoft Entra tenant ID:');
		if (
			typeof tenantId !== 'string' ||
			tenantId.length > 253 ||
			!ENTRA_TENANT_PATTERN.test(tenantId)
		) {
			throw new Error('Microsoft Entra tenant ID must be a UUID or fully qualified tenant domain');
		}

		const clientId = await promptInput('Enter Microsoft Entra client ID:');
		if (!ENTRA_CLIENT_ID_PATTERN.test(clientId)) {
			throw new Error('Microsoft Entra client ID must be a UUID');
		}

		const clientSecret = await promptInputSecret('Enter Microsoft Entra client secret:');
		if (!clientSecret || hasControlCharacters(clientSecret)) {
			throw new Error(
				'Microsoft Entra client secret is required and must not contain control characters',
			);
		}

		return {
			type: 'entra',
			tenantId,
			clientId,
			clientSecret,
			scope: ENTRA_SCOPE,
		};
	}

	validateOtelEndpoint(endpoint) {
		if (
			typeof endpoint !== 'string' ||
			hasControlCharacters(endpoint) ||
			/\s/.test(endpoint) ||
			endpoint.includes('\\') ||
			endpoint.includes('#') ||
			endpoint.indexOf('?') === endpoint.length - 1
		) {
			throw new Error('OTLP endpoint must be a valid HTTPS URL');
		}

		const rawAuthority = getRawAuthorityParts(endpoint);
		if (!rawAuthority || rawAuthority.hostname.includes('%')) {
			throw new Error('OTLP endpoint must be a valid HTTPS URL');
		}

		const rawHostname = rawAuthority.hostname.startsWith('[')
			? rawAuthority.hostname.slice(1, -1)
			: rawAuthority.hostname;
		if (isLegacyIpv4Like(rawHostname) && !isCanonicalIpv4(rawHostname)) {
			throw new Error('OTLP endpoint must be a valid HTTPS URL');
		}

		try {
			const parsedEndpoint = new URL(endpoint);
			const parsedHostname = parsedEndpoint.hostname.startsWith('[')
				? parsedEndpoint.hostname.slice(1, -1)
				: parsedEndpoint.hostname;
			if (
				parsedEndpoint.protocol !== 'https:' ||
				!parsedEndpoint.hostname ||
				(isIP(parsedHostname) === 4 && rawHostname !== parsedHostname) ||
				!isValidHostname(parsedEndpoint.hostname) ||
				parsedEndpoint.username ||
				parsedEndpoint.password ||
				parsedEndpoint.hash
			) {
				throw new Error();
			}
		} catch {
			throw new Error('OTLP endpoint must be a valid HTTPS URL');
		}
	}
	validateStaticHeaderName(name, headerNames) {
		const normalizedName = typeof name === 'string' ? name.toLowerCase() : '';
		if (
			!name ||
			!HEADER_NAME_PATTERN.test(name) ||
			RESERVED_HEADERS.has(normalizedName) ||
			headerNames.has(normalizedName)
		) {
			throw new Error('Static header name is invalid or duplicated');
		}
		return normalizedName;
	}

	async encryptDestinationSecrets(destinationConfig, publicKey) {
		if (destinationConfig.destination === 'newrelic') {
			const keyToEncrypt = [LogForwardingKeys.LICENSE_KEY, LogForwardingKeys.HEC_TOKEN].find(
				key => key in destinationConfig.config,
			);
			if (!keyToEncrypt) {
				throw new Error('No valid key to encrypt found in the configuration');
			}
			return {
				...destinationConfig,
				config: {
					...destinationConfig.config,
					[keyToEncrypt]: await encryptSecrets(publicKey, destinationConfig.config[keyToEncrypt]),
				},
			};
		}

		if (destinationConfig.destination === 'otel') {
			const { auth } = destinationConfig.config;
			if (auth.type === 'staticHeaders') {
				return {
					...destinationConfig,
					config: {
						...destinationConfig.config,
						auth: {
							...auth,
							headers: await Promise.all(
								auth.headers.map(async header => ({
									...header,
									value: await encryptSecrets(publicKey, header.value),
								})),
							),
						},
					},
				};
			}
			if (auth.type === 'entra') {
				return {
					...destinationConfig,
					config: {
						...destinationConfig.config,
						auth: {
							...auth,
							clientSecret: await encryptSecrets(publicKey, auth.clientSecret),
						},
					},
				};
			}
			throw new Error(`Unsupported OTLP auth type: ${auth.type}`);
		}

		throw new Error('No valid key to encrypt found in the configuration');
	}
}

SetLogForwardingCommand.description = `Sets the log forwarding destination for API mesh.

- Select a log forwarding destination - Choose from the available New Relic and OpenTelemetry options.

New Relic:
- Enter the base URI - Provide the HTTPS URI for the New Relic log API. For example, U.S. accounts can use https://log-api.newrelic.com/log/v1.
- Enter the license key - Provide the INGEST-LICENSE API key.

OpenTelemetry:
- Enter the endpoint - Provide the HTTPS OTLP logs endpoint. The protocol is set to http/protobuf.
- Select the authentication type - Provide one or more static header name/value pairs, or Microsoft Entra tenant ID, client ID, and client secret. The Azure Monitor scope is set automatically.`;

module.exports = SetLogForwardingCommand;

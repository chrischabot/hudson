function isAsciiLetter(code: number): boolean {
	return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isEmailLocalCode(code: number): boolean {
	return (
		isAsciiLetter(code) ||
		(code >= 48 && code <= 57) ||
		code === 46 ||
		code === 95 ||
		code === 37 ||
		code === 43 ||
		code === 45
	);
}

function isEmailDomainCode(code: number): boolean {
	return isAsciiLetter(code) || (code >= 48 && code <= 57) || code === 46 || code === 45;
}

export function scrubEmailsLinear(text: string): string {
	// invariant(01-effect-v4-core-layers-protocol-store §RedactorLive): linear O(N) '@' index scanner avoids ReDoS backtracking on large base64url payloads without '@', handles arbitrarily long local parts without dangling prefixes, and backs off across domain labels to the longest valid alphabetic TLD.
	let at = text.indexOf("@");
	if (at === -1) return text;
	let out = "";
	let cursor = 0;
	while (at !== -1) {
		let start = at;
		while (start > cursor && isEmailLocalCode(text.charCodeAt(start - 1))) {
			start -= 1;
		}
		while (start < at && text.charCodeAt(start) === 46) {
			start += 1;
		}
		let rawEnd = at + 1;
		const domainCeil = Math.min(text.length, at + 1 + 255);
		while (rawEnd < domainCeil && isEmailDomainCode(text.charCodeAt(rawEnd))) {
			rawEnd += 1;
		}
		let bestEnd = -1;
		let labelStart = at + 1;
		let labelIndex = 0;
		while (labelStart < rawEnd) {
			let labelEnd = labelStart;
			while (labelEnd < rawEnd && text.charCodeAt(labelEnd) !== 46) {
				labelEnd += 1;
			}
			if (labelEnd === labelStart) break;
			if (labelIndex >= 1) {
				let alphaEnd = labelStart;
				while (alphaEnd < labelEnd && isAsciiLetter(text.charCodeAt(alphaEnd))) {
					alphaEnd += 1;
				}
				const alphaLen = alphaEnd - labelStart;
				if (alphaEnd === labelEnd && alphaLen >= 2) {
					bestEnd = labelEnd;
				} else if (alphaLen >= 2 && text.charCodeAt(alphaEnd) === 45) {
					bestEnd = alphaEnd;
				}
			}
			if (text.charCodeAt(labelStart) === 45 || text.charCodeAt(labelEnd - 1) === 45) {
				break;
			}
			if (labelEnd >= rawEnd) break;
			labelStart = labelEnd + 1;
			labelIndex += 1;
		}
		if (at - start > 0 && bestEnd > at + 1) {
			out += text.slice(cursor, start);
			out += "[REDACTED]";
			cursor = bestEnd;
			at = text.indexOf("@", bestEnd);
		} else {
			at = text.indexOf("@", at + 1);
		}
	}
	if (cursor === 0) return text;
	return out + text.slice(cursor);
}

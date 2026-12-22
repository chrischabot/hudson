import { connect } from "node:net";

const socket = connect(process.env.HUDSON_HELPER_SOCKET ?? "");
socket.setEncoding("utf8");
socket.on("connect", () =>
	socket.write(
		`${JSON.stringify({
			op: "git.credential",
			host: process.argv[2] ?? "",
			...(process.env.HUDSON_HELPER_TOKEN ? { token: process.env.HUDSON_HELPER_TOKEN } : {}),
		})}\n`,
	),
);
socket.on("data", (chunk: string) => process.stdout.write(`helper=${chunk}`));
socket.on("error", (error) => {
	process.stdout.write(`helper-error=${error.message}\n`);
	process.exitCode = 1;
});

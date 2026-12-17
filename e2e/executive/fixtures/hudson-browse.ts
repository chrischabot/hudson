import { findHudsonBrowseBinary } from "@hudson/broker/browser/sidecar";

const BUILD_HUDSON_BROWSE =
	"cargo build --locked --manifest-path native/browse/Cargo.toml -p hudson-browse";

export const requireHudsonBrowse = () => {
	if (findHudsonBrowseBinary() !== undefined) return;
	throw new Error(
		`These journeys drive the real hudson-browse helper, which this checkout has not built. Build it with: ${BUILD_HUDSON_BROWSE}`,
	);
};

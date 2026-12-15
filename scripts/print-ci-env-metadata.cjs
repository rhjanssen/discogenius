const { execFileSync } = require("node:child_process");
console.log("D67_NODE_VERSION=" + process.versions.node);
console.log("D67_YARN_VERSION=" + execFileSync("yarn", ["--version"], { encoding: "utf8" }).trim());
console.log("D67_PLATFORM=" + process.platform);

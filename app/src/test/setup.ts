import "@testing-library/jest-dom";
import { configure } from "@testing-library/react";

// One second is too short for a whole settings page while the other tests keep the computer busy.
configure({ asyncUtilTimeout: 5_000 });

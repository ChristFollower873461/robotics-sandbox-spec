import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  clamp,
  distance,
  interpolateAngle,
  lerp,
  magnitude,
  normalizeAngle,
  shortestAngleDelta,
} from "../src/core/geometry.js";
import {
  detectArmCollision,
  evaluatePoseCollision,
  obstacleContainsPoint,
  pointInCircle,
  pointInRect,
  segmentIntersectsCircle,
  segmentIntersectsRect,
  segmentsIntersect,
} from "../src/core/collision/collision.js";
import {
  MAX_LINK_LENGTH,
  MIN_LINK_LENGTH,
  forwardKinematics,
  inverseKinematics,
  jointsFromDegrees,
  jointsToDegrees,
  manipulabilityMetrics,
} from "../src/core/kinematics/planarArm.js";
import {
  SCENARIO_FORMAT,
  hydrateScenario,
  serializeScenario,
} from "../src/core/scenario/scenario.js";
import {
  buildConfigurationSpace,
  findConfigurationPath,
} from "../src/core/planning/configurationSpace.js";
import { planWaypointTrajectory } from "../src/core/planning/pathPlanner.js";
import {
  LEGACY_WORKCELL_FORMAT,
  WORKCELL_FORMAT,
  createWorkcellSnapshot,
  hydrateWorkcell,
  migrateWorkcellPayload,
  normalizeWorkcell,
  serializeWorkcell,
  validateWorkcellSnapshot,
  workcellFromPreset,
} from "../src/core/environment/workcell.js";
import {
  ROBOT_PROFILE_FORMAT,
  hydrateRobotProfile,
  serializeRobotProfile,
  validateRobotProfile,
} from "../src/core/robot/profile.js";
import {
  ROBOT_PROFILES,
  canLaunchPlanarWorkbench,
  getInteractiveRobotProfiles,
  getRobotProfilesByPlatformClass,
} from "../src/ui/robotProfiles.js";

function approxEqual(actual, expected, tolerance = 1e-6) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `Expected ${actual} to be within ${tolerance} of ${expected}`);
}

test("forwardKinematics computes the expected fully-extended pose", () => {
  const pose = forwardKinematics([100, 50], [0, 0]);

  approxEqual(pose.endEffector.x, 150);
  approxEqual(pose.endEffector.y, 0);
  approxEqual(pose.workspace.minReach, 50);
  approxEqual(pose.workspace.maxReach, 150);
});

test("inverseKinematics marks far-away targets as unreachable", () => {
  const result = inverseKinematics([100, 50], { x: 400, y: 0 });

  assert.equal(result.reachable, false);
  assert.equal(result.joints, null);
});

test("planWaypointTrajectory reports valid for a reachable, obstacle-free waypoint list", () => {
  const plan = planWaypointTrajectory({
    linkLengths: [170, 130],
    startJoints: [0.4, 0.2],
    waypoints: [
      { id: "wp-1", x: 180, y: 80 },
      { id: "wp-2", x: 210, y: 40 },
    ],
    obstacles: [],
  });

  assert.equal(plan.empty, false);
  assert.equal(plan.unreachableWaypoints.length, 0);
  assert.equal(plan.blockedWaypoints.length, 0);
  assert.equal(plan.totalCollisionCount, 0);
  assert.equal(plan.valid, true);
});

test("manipulabilityMetrics exposes singular and well-conditioned arm poses", () => {
  const singular = manipulabilityMetrics([170, 130], [0, 0]);
  const bent = manipulabilityMetrics([170, 130], [0, Math.PI / 2]);

  assert.equal(singular.singular, true);
  assert.equal(singular.normalized, 0);
  assert.equal(Number.isFinite(singular.condition), false);
  approxEqual(bent.normalized, 1);
  assert.equal(bent.singular, false);
  assert.ok(Number.isFinite(bent.condition));
});

test("configuration-space A* finds a collision-free detour", () => {
  const profile = ROBOT_PROFILES[0];
  const plan = planWaypointTrajectory({
    linkLengths: profile.linkLengths,
    startJoints: jointsFromDegrees(profile.jointsDegrees),
    waypoints: profile.waypoints,
    elbow: profile.elbow,
    obstacles: profile.obstacles,
    planner: "grid",
    gridResolution: 58,
  });

  assert.equal(plan.valid, true);
  assert.equal(plan.totalCollisionCount, 0);
  assert.ok(plan.plannerExpanded > 0);
  assert.ok(
    plan.segments.some((segment) => segment.plannerUsed === "joint-space-a-star")
  );
});

test("configuration-space occupancy and direct A* API are deterministic", () => {
  const profile = ROBOT_PROFILES[1];
  const space = buildConfigurationSpace({
    linkLengths: profile.linkLengths,
    obstacles: profile.obstacles,
    resolution: 40,
  });
  const start = jointsFromDegrees(profile.jointsDegrees);
  const goal = inverseKinematics(
    profile.linkLengths,
    profile.waypoints[0],
    profile.elbow
  ).joints;
  const result = findConfigurationPath(space, start, goal);

  assert.equal(space.occupied.length, 1600);
  assert.ok(space.occupied.some((value) => value === 1));
  assert.equal(result.found, true);
  assert.deepEqual(result.joints[0], start);
  assert.deepEqual(result.joints.at(-1), goal);
});

test("robot profiles separate interactive arms from the multi-platform catalog", () => {
  const reviewedCatalogGeometry = new Map([
    ["toddlerbot-2", "inferred"],
    ["pupper-v3", "source-dimensioned"],
    ["crazyflie-2-1-plus", "source-dimensioned"],
  ]);
  assert.equal(ROBOT_PROFILES.length, 13);
  assert.equal(getRobotProfilesByPlatformClass("arm").length, 7);
  assert.equal(getRobotProfilesByPlatformClass("humanoid").length, 2);
  assert.equal(getRobotProfilesByPlatformClass("quadruped").length, 2);
  assert.equal(getRobotProfilesByPlatformClass("drone").length, 2);
  assert.equal(
    ROBOT_PROFILES.filter((profile) => profile.topology === "single").length,
    5
  );
  assert.equal(
    ROBOT_PROFILES.filter((profile) => profile.topology === "dual").length,
    2
  );
  assert.ok(ROBOT_PROFILES.some((profile) => profile.region === "AMERICAN"));
  assert.ok(ROBOT_PROFILES.some((profile) => profile.region === "EUROPEAN"));
  for (const profile of ROBOT_PROFILES) {
    assert.equal(profile.format, ROBOT_PROFILE_FORMAT);
    assert.equal(profile.recordStatus, "reviewed");
    assert.match(profile.sourceCheckedAt, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(profile.sourceCheckedAt >= "2026-07-30");
    assert.ok(Date.parse(`${profile.sourceCheckedAt}T00:00:00Z`) <= Date.now());
    assert.equal(validateRobotProfile(profile).valid, true);
    assert.match(profile.sourceUrl, /^https:\/\//);
    assert.ok(profile.openScope.length > 10);
    assert.ok(profile.license.length > 2);
    assert.ok(profile.geometryTruth.length > 10);
    assert.ok(
      ["arm", "humanoid", "quadruped", "drone"].includes(
        profile.platformClass
      )
    );
    assert.ok(profile.sources.length >= 2);
    assert.ok(profile.publishedClaims.length >= 1);
    if (canLaunchPlanarWorkbench(profile)) {
      assert.equal(profile.geometryStatus, "normalized");
      assert.ok(["single", "dual"].includes(profile.topology));
      assert.equal(profile.linkLengths.length, 2);
    } else {
      assert.equal(profile.simulationSupport, "catalog-only");
      assert.equal(
        profile.geometryStatus,
        reviewedCatalogGeometry.get(profile.id) || "unverified"
      );
      assert.equal(profile.topology, undefined);
      assert.equal(profile.linkLengths, undefined);
    }
  }
});

test("robot-profile/v1 round-trips and rejects broken provenance", () => {
  const profile = ROBOT_PROFILES[0];
  const hydrated = hydrateRobotProfile(serializeRobotProfile(profile));

  assert.equal(hydrated.id, profile.id);
  assert.equal(hydrated.sources[0].url, profile.sources[0].url);
  assert.equal(Object.isFrozen(hydrated), true);

  const invalid = structuredClone(profile);
  invalid.publishedClaims[0].sourceIds = ["missing-source"];
  const result = validateRobotProfile(invalid);
  assert.equal(result.valid, false);
  assert.match(result.errors.join(" "), /unknown source/);
  assert.throws(() => hydrateRobotProfile(invalid), /Invalid robot profile/);
});

test("every interactive arm profile ships with a valid A* demo route", () => {
  const interactiveProfiles = getInteractiveRobotProfiles();
  assert.equal(interactiveProfiles.length, 7);
  for (const profile of interactiveProfiles) {
    const plan = planWaypointTrajectory({
      linkLengths: profile.linkLengths,
      startJoints: jointsFromDegrees(profile.jointsDegrees),
      waypoints: profile.waypoints,
      elbow: profile.elbow,
      obstacles: profile.obstacles,
      planner: "grid",
      gridResolution: 58,
    });

    assert.equal(plan.valid, true, `${profile.model} route should be valid`);
    assert.ok(
      plan.segments.some(
        (segment) => segment.plannerUsed === "joint-space-a-star"
      ),
      `${profile.model} should demonstrate an A* detour`
    );
  }
});

test("catalog profiles cannot cross the planar teaching-model boundary", () => {
  const catalogProfile = getRobotProfilesByPlatformClass("humanoid")[0];

  assert.equal(canLaunchPlanarWorkbench(catalogProfile), false);

  const withFakeTeachingGeometry = {
    ...structuredClone(catalogProfile),
    linkLengths: [100, 100],
  };
  const geometryResult = validateRobotProfile(withFakeTeachingGeometry);
  assert.equal(geometryResult.valid, false);
  assert.match(
    geometryResult.errors.join(" "),
    /catalog-only profiles must not define linkLengths/
  );

  const withWrongEngine = {
    ...structuredClone(catalogProfile),
    simulationEngine: "planar-arm-v1",
  };
  const engineResult = validateRobotProfile(withWrongEngine);
  assert.equal(engineResult.valid, false);
  assert.match(engineResult.errors.join(" "), /locomotion-catalog/);
});

test("workcell presets expose calibrated millimeter geometry", () => {
  const workcell = workcellFromPreset("packing");

  assert.equal(workcell.name, "PACKING CELL");
  assert.equal(workcell.width, 1200);
  assert.equal(workcell.height, 900);
  assert.equal(workcell.fixtures.length, 3);
  assert.ok(workcell.fixtures.every((fixture) => fixture.source === "preset"));
});

test("workcell JSON round-trips fixtures without embedding the reference image", () => {
  const workcell = normalizeWorkcell({
    name: "PHOTO CELL",
    width: 1100,
    height: 760,
    robotBase: { x: 40, y: -20 },
    reference: {
      fileName: "shop-floor.jpg",
      widthPx: 2400,
      heightPx: 1600,
      opacity: 0.5,
      imageDataUrl: "data:image/jpeg;base64,not-exported",
    },
    fixtures: [
      {
        id: "table-a",
        name: "TABLE A",
        kind: "table",
        type: "rect",
        x: 230,
        y: 80,
        width: 300,
        height: 180,
        source: "traced",
      },
    ],
  });
  const json = serializeWorkcell(workcell, {
    profileId: "interbotix-wx250s",
    topology: "single",
  });
  const snapshot = JSON.parse(json);
  const hydrated = hydrateWorkcell(json);

  assert.equal(snapshot.format, WORKCELL_FORMAT);
  assert.equal(snapshot.units, "mm");
  assert.equal(snapshot.coordinateFrame.axes.z, "+up");
  assert.equal(snapshot.bounds.depth, 760);
  assert.equal(snapshot.calibration.reference.fileName, "shop-floor.jpg");
  assert.equal(snapshot.calibration.imageEmbedded, false);
  assert.equal(snapshot.robotSystems[0].mounts.length, 1);
  assert.equal(snapshot.fixtures[0].geometry.type, "box");
  assert.equal(snapshot.fixtures[0].geometry.width, 300);
  assert.equal(snapshot.fixtures[0].provenance.method, "traced");
  assert.doesNotMatch(json, /not-exported/);
  assert.equal(hydrated.width, 1100);
  assert.equal(hydrated.robotBase.x, 40);
  assert.equal(hydrated.fixtures[0].name, "TABLE A");
  assert.equal(hydrated.fixtures[0].width, 300);
});

test("workcell normalization clamps unsafe bounds and fixture counts", () => {
  const workcell = normalizeWorkcell({
    width: 100000,
    height: 10,
    robotBase: { x: 9000, y: -9000 },
    fixtures: Array.from({ length: 220 }, (_, index) => ({
      id: `fixture-${index}`,
      type: "rect",
      x: 9000,
      y: -9000,
      width: 0,
      height: 9999,
    })),
  });
  const snapshot = createWorkcellSnapshot(workcell);

  assert.equal(workcell.width, 4000);
  assert.equal(workcell.height, 300);
  assert.equal(workcell.fixtures.length, 200);
  assert.equal(workcell.robotBase.x, 2000);
  assert.equal(workcell.robotBase.y, -150);
  assert.equal(workcell.fixtures[0].x, 2000);
  assert.equal(workcell.fixtures[0].y, -150);
  assert.equal(snapshot.fixtures[0].geometry.width, 10);
});

test("workcell v1 imports migrate deterministically to validated v2 geometry", () => {
  const legacy = {
    format: LEGACY_WORKCELL_FORMAT,
    savedAt: "2026-07-30T00:00:00.000Z",
    units: "mm",
    name: "LEGACY DUAL CELL",
    bounds: { width: 1200, height: 800 },
    robot: {
      profileId: "aloha-stationary",
      topology: "dual",
      base: { x: 20, y: -30 },
      baseSeparation: 220,
      geometryStatus: "normalized-planar-teaching-model",
    },
    calibration: {
      method: "photo-bounds",
      referenceFile: "cell.png",
      referencePixels: { width: 2400, height: 1600 },
      imageEmbedded: false,
    },
    fixtures: [
      {
        id: "guard",
        name: "GUARD",
        kind: "guard",
        type: "rect",
        x: 0,
        y: 350,
        width: 1100,
        height: 20,
        source: "traced",
      },
    ],
  };

  const migrated = migrateWorkcellPayload(legacy);
  const hydrated = hydrateWorkcell(legacy);

  assert.equal(migrated.format, WORKCELL_FORMAT);
  assert.equal(migrated.migration.fromFormat, LEGACY_WORKCELL_FORMAT);
  assert.equal(migrated.bounds.depth, 800);
  assert.equal(migrated.robotSystems[0].mounts.length, 2);
  assert.equal(migrated.robotSystems[0].mounts[0].pose.x, -90);
  assert.equal(migrated.robotSystems[0].mounts[1].pose.x, 130);
  assert.equal(migrated.fixtures[0].geometry.depth, 20);
  assert.equal(validateWorkcellSnapshot(migrated).valid, true);
  assert.equal(hydrated.robotBase.x, 20);
  assert.equal(hydrated.fixtures[0].source, "traced");
});

test("workcell v2 validation rejects embedded images and invalid transforms", () => {
  const snapshot = createWorkcellSnapshot(workcellFromPreset("bench"), {
    profileId: "interbotix-wx250s",
    topology: "single",
    geometryStatus: "normalized",
  });
  const invalid = structuredClone(snapshot);
  invalid.calibration.method = "homography";
  invalid.calibration.imageEmbedded = true;
  invalid.calibration.transform = [1, 0, 0];

  const result = validateWorkcellSnapshot(invalid);
  assert.equal(result.valid, false);
  assert.match(result.errors.join(" "), /imageEmbedded/);
  assert.match(result.errors.join(" "), /3×3 matrix/);
  assert.match(result.errors.join(" "), /homography calibration/);
});

test("workcell import rejects unknown file formats", () => {
  assert.throws(
    () => hydrateWorkcell({ format: "another-tool/v9" }),
    /Unsupported workcell format/
  );
});

test("geometry helpers clamp, interpolate, and wrap angles across the pi boundary", () => {
  assert.equal(clamp(15, 0, 10), 10);
  assert.equal(clamp(-3, 0, 10), 0);
  assert.equal(lerp(10, 20, 0.25), 12.5);
  approxEqual(distance({ x: 1, y: 2 }, { x: 4, y: 6 }), 5);
  approxEqual(magnitude({ x: 3, y: 4 }), 5);

  approxEqual(normalizeAngle(3 * Math.PI), Math.PI);
  approxEqual(normalizeAngle(-Math.PI), Math.PI);
  approxEqual(shortestAngleDelta(Math.PI - 0.1, -Math.PI + 0.1), 0.2);
  approxEqual(interpolateAngle(Math.PI - 0.2, -Math.PI + 0.2, 0.5), Math.PI);
});

test("collision primitives detect circle, rectangle, segment, and arm link intersections", () => {
  const circle = { id: "c1", type: "circle", x: 100, y: 0, radius: 20 };
  const rect = { id: "r1", type: "rect", x: 0, y: 100, width: 40, height: 20 };

  assert.equal(pointInCircle({ x: 110, y: 0 }, circle), true);
  assert.equal(pointInCircle({ x: 125, y: 0 }, circle), false);
  assert.equal(pointInRect({ x: 20, y: 110 }, rect), true);
  assert.equal(pointInRect({ x: 25, y: 100 }, rect), false);
  assert.equal(obstacleContainsPoint({ x: 100, y: 15 }, circle), true);
  assert.equal(obstacleContainsPoint({ x: 0, y: 100 }, rect), true);

  assert.equal(
    segmentsIntersect({ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }, { x: 10, y: 0 }),
    true
  );
  assert.equal(
    segmentsIntersect({ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 5 }, { x: 10, y: 5 }),
    false
  );
  assert.equal(
    segmentsIntersect({ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 0 }, { x: 20, y: 0 }),
    true
  );

  assert.equal(segmentIntersectsCircle({ x: 0, y: 0 }, { x: 150, y: 0 }, circle), true);
  assert.equal(segmentIntersectsCircle({ x: 0, y: 30 }, { x: 150, y: 30 }, circle), false);
  assert.equal(segmentIntersectsRect({ x: 0, y: 0 }, { x: 0, y: 150 }, rect), true);
  assert.equal(segmentIntersectsRect({ x: 50, y: 0 }, { x: 50, y: 150 }, rect), false);

  const hit = evaluatePoseCollision([100, 60], [0, 0], [circle, rect]);
  assert.equal(hit.colliding, true);
  assert.equal(hit.collisions.length, 2);
  assert.ok(hit.collisions.every((entry) => entry.obstacleId === "c1"));

  const clear = detectArmCollision(
    [
      { x: 0, y: 0 },
      { x: -100, y: 0 },
      { x: -160, y: 0 },
    ],
    [circle, rect]
  );
  assert.equal(clear.colliding, false);
  assert.equal(clear.collisions.length, 0);
});

test("scenario serialization round-trips state and hydrates the committed showcase snapshot", () => {
  const rawShowcase = readFileSync(
    new URL("../examples/scenarios/showcase-scenario.json", import.meta.url),
    "utf8"
  );
  const hydrated = hydrateScenario(rawShowcase);

  assert.equal(hydrated.scenarioName, "Showcase Snapshot");
  assert.equal(hydrated.mode, "path");
  assert.deepEqual(hydrated.arm.linkLengths, [170, 130]);
  assert.equal(hydrated.arm.elbow, "down");
  assert.equal(hydrated.path.waypoints.length, 3);
  assert.equal(hydrated.obstacles.length, 1);

  const reserialized = serializeScenario(hydrated);
  const parsed = JSON.parse(reserialized);
  const roundTripped = hydrateScenario(reserialized);

  assert.equal(parsed.format, SCENARIO_FORMAT);
  assert.deepEqual(roundTripped.arm.linkLengths, hydrated.arm.linkLengths);
  approxEqual(jointsToDegrees(roundTripped.arm.joints)[0], 30, 1e-3);
  approxEqual(jointsToDegrees(roundTripped.arm.joints)[1], 15, 1e-3);
  assert.deepEqual(roundTripped.target, hydrated.target);
  assert.deepEqual(roundTripped.obstacles, hydrated.obstacles);
});

test("hydrateScenario sanitizes invalid modes, bounds, and missing fields", () => {
  const hydrated = hydrateScenario({
    mode: "unknown-mode",
    arm: { linkLengths: [5, 9999], elbow: "sideways" },
    path: {
      playbackSpeed: 99,
      waypoints: [{ x: "bad", y: 40 }],
    },
    obstacles: [
      { type: "circle", x: 10, y: 20, radius: 2 },
      { type: "rect", x: 30, y: 40, width: 999, height: 1 },
    ],
  });

  assert.equal(hydrated.scenarioName, "Imported Scenario");
  assert.equal(hydrated.mode, "fk");
  assert.equal(hydrated.arm.elbow, "down");
  assert.equal(hydrated.path.playbackSpeed, 3);
  assert.equal(hydrated.path.waypoints[0].x, 0);
  assert.equal(hydrated.path.waypoints[0].label, "P1");
  assert.equal(hydrated.obstacles[0].radius, 12);
  assert.equal(hydrated.obstacles[1].width, 220);
  assert.equal(hydrated.obstacles[1].height, 20);
  assert.deepEqual(hydrated.arm.linkLengths, [MIN_LINK_LENGTH, MAX_LINK_LENGTH]);
});

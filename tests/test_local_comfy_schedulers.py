"""Local: ComfyUI-style scheduler presets (normal, beta57, ...) on H3 flow sigmas."""
import unittest

from studio.compilers.media_grid import generate_scheduler_knots

# reference values from ComfyUI's own calculate_sigmas (flow shift 4, 8 steps), rounded to 4 places
COMFY = {
    "normal": "1,0.9602,0.9096,0.843,0.7517,0.6187,0.4067,0.0158,0",
    "beta57": "1,0.97,0.9114,0.8221,0.6942,0.5183,0.3005,0.093,0",
    "beta_comfy": "1,0.9851,0.9493,0.8908,0.8006,0.6633,0.4624,0.1976,0",
    "exponential": "1,0.4542,0.2063,0.0937,0.0426,0.0193,0.0088,0.004,0",
    "kl_optimal": "1,0.7984,0.6299,0.4837,0.3525,0.2312,0.1161,0.004,0",
    "linear_quadratic": "1,0.9937,0.9875,0.9812,0.975,0.9094,0.725,0.4219,0",
}


class ComfySchedulerTest(unittest.TestCase):
    def test_matches_comfyui(self):
        for name, ref in COMFY.items():
            ours = [float(x) for x in generate_scheduler_knots(name, 8, 4.0).split(",")]
            want = [float(x) for x in ref.split(",")]
            self.assertEqual(len(ours), len(want), name)
            for a, b in zip(ours, want):
                self.assertAlmostEqual(a, b, delta=2e-4, msg=name)

    def test_strictly_decreasing_for_any_steps(self):
        for name in COMFY:
            for steps in (2, 4, 6, 20, 40):
                v = [float(x) for x in generate_scheduler_knots(name, steps, 3.0).split(",")]
                self.assertEqual(len(v), steps + 1)
                self.assertTrue(all(a > b for a, b in zip(v, v[1:])), (name, steps))


if __name__ == "__main__":
    unittest.main()

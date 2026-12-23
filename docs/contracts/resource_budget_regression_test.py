import unittest

class TestResourceBudgetRegression(unittest.TestCase):
    def test_success_budget_within_limits(self):
        declared_budget = 1000
        max_limit = 2000
        self.assertLessEqual(declared_budget, max_limit)

    def test_failure_budget_exceeded(self):
        declared_budget = 2500
        max_limit = 2000
        self.assertGreater(declared_budget, max_limit)

    def test_boundary_condition_exact_limit(self):
        declared_budget = 2000
        max_limit = 2000
        self.assertEqual(declared_budget, max_limit)

if __name__ == '__main__':
    unittest.main()

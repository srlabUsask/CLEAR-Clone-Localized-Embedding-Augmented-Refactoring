"""
Identical guards across two service classes — Extract Method (or shared
helper module) opportunity.
"""


class UserService:
    def create(self, name, age):
        if name is None or name == "":
            raise ValueError("name is required")
        if age < 0 or age > 150:
            raise ValueError("age out of range")
        # ... persistence ...


class AccountService:
    def create(self, name, age):
        if name is None or name == "":
            raise ValueError("name is required")
        if age < 0 or age > 150:
            raise ValueError("age out of range")
        # ... persistence ...

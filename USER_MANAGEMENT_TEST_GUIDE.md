# User Management Quick Test Guide

## Prerequisites
1. Server must be running on http://localhost:3000
2. You need a valid admin or manager token

## Quick Test Steps

### Step 1: Login to Get Token
```bash
# Login as admin
POST http://localhost:3000/auth/login
Content-Type: application/json

{
  "email": "admin@ims.com",
  "password": "123"
}
```

Save the `token` from the response.

---

### Step 2: Test Get All Users
```bash
GET http://localhost:3000/user-management/users
Authorization: Bearer YOUR_TOKEN_HERE
```

**Expected:** List of users with pagination

---

### Step 3: Test Get User Stats
```bash
GET http://localhost:3000/user-management/stats
Authorization: Bearer YOUR_TOKEN_HERE
```

**Expected:** Statistics about users by role and status

---

### Step 4: Test Create User
```bash
POST http://localhost:3000/user-management/users
Authorization: Bearer YOUR_TOKEN_HERE
Content-Type: application/json

{
  "email": "testuser@example.com",
  "password": "testpass123",
  "firstName": "Test",
  "lastName": "User",
  "contactNumber": "1234567890",
  "role": "staff"
}
```

**Expected:** User created successfully message

---

### Step 5: Test Get Specific User
```bash
# Replace {id} with the ID from step 4
GET http://localhost:3000/user-management/users/{id}
Authorization: Bearer YOUR_TOKEN_HERE
```

**Expected:** User details without password

---

### Step 6: Test Deactivate User
```bash
# Replace {id} with user ID
PATCH http://localhost:3000/user-management/users/{id}/deactivate
Authorization: Bearer YOUR_TOKEN_HERE
```

**Expected:** User deactivated successfully

---

### Step 7: Test Activate User
```bash
# Replace {id} with user ID
PATCH http://localhost:3000/user-management/users/{id}/activate
Authorization: Bearer YOUR_TOKEN_HERE
```

**Expected:** User activated successfully

---

### Step 8: Test Update User Role
```bash
# Replace {id} with user ID
PATCH http://localhost:3000/user-management/users/{id}/role
Authorization: Bearer YOUR_TOKEN_HERE
Content-Type: application/json

{
  "role": "manager"
}
```

**Expected:** User role updated successfully

---

### Step 9: Test Access Control

#### As Staff User (should fail for most operations):
1. Login as staff user
2. Try to access `/user-management/users`
3. Should get 403 Forbidden error

#### As Manager (should work for non-admin users):
1. Login as manager
2. Try to deactivate a staff user - should work
3. Try to deactivate an admin user - should fail with 403

---

## Postman Collection Import

You can create a Postman collection with these requests:

1. Create a new Collection: "User Management"
2. Add environment variable:
   - `baseUrl`: http://localhost:3000
   - `token`: (will be set after login)
3. Add all the above requests
4. Use `{{baseUrl}}` and `{{token}}` variables

---

## Common Issues

### 401 Unauthorized
**Problem:** Token is missing or invalid  
**Solution:** Make sure you're sending the token in Authorization header

### 403 Forbidden
**Problem:** User doesn't have required role  
**Solution:** Login with admin or manager account

### 404 User Not Found
**Problem:** User ID doesn't exist  
**Solution:** Use `/user-management/users` to get valid user IDs

---

## Role Access Summary

| Operation | Admin | Manager | Staff |
|-----------|-------|---------|-------|
| List Users | ✅ | ✅ | ❌ |
| Create User | ✅ | ✅ | ❌ |
| View User | ✅ | ✅ | Self Only |
| Update User | ✅ | Non-Admin | Self Only |
| Activate/Deactivate | ✅ | ✅* | ❌ |
| Change Role | ✅ | ❌ | ❌ |
| Delete User | ✅ | ❌ | ❌ |

*Managers cannot modify admin users

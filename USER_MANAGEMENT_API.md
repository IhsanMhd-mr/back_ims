# User Management API Documentation

## Overview
The User Management API provides comprehensive role-based access control (RBAC) for managing users in the IMS system. All endpoints require authentication and specific role permissions.

## Base URL
```
/user-management
```

## Authentication
All endpoints require a Bearer token in the Authorization header:
```
Authorization: Bearer <your_jwt_token>
```

## Role Hierarchy
- **superadmin**: Full access to all operations
- **admin**: Full access except modifying other admins
- **manager**: Can manage staff and users, cannot manage admins
- **staff**: Can only view and update own profile
- **user**: Basic access

---

## Endpoints

### 1. Get User Statistics
Get overview statistics of all users.

**Endpoint:** `GET /user-management/stats`  
**Access:** Admin, Manager

**Response:**
```json
{
  "success": true,
  "data": {
    "total": 10,
    "active": 8,
    "inactive": 1,
    "deleted": 1,
    "byRole": {
      "admin": 2,
      "manager": 2,
      "staff": 3,
      "user": 3
    }
  }
}
```

---

### 2. Get All Users
Retrieve all users with filtering, pagination, and search.

**Endpoint:** `GET /user-management/users`  
**Access:** Admin, Manager

**Query Parameters:**
- `page` (optional): Page number (default: 1)
- `limit` (optional): Items per page (default: 20)
- `role` (optional): Filter by role (admin, manager, staff, user)
- `status` (optional): Filter by status (ACTIVE, INACTIVE, DELETED, PENDING)
- `search` (optional): Search in name, email, or contact

**Example Request:**
```http
GET /user-management/users?page=1&limit=10&role=staff&status=ACTIVE&search=john
```

**Response:**
```json
{
  "success": true,
  "data": [
    {
      "id": 1,
      "email": "john@example.com",
      "first_name": "John",
      "last_name": "Doe",
      "contact_number": "1234567890",
      "role": "staff",
      "status": "ACTIVE",
      "admin_active": true,
      "createdAt": "2026-01-01T00:00:00.000Z",
      "updatedAt": "2026-01-14T00:00:00.000Z"
    }
  ],
  "meta": {
    "total": 50,
    "page": 1,
    "limit": 10,
    "pages": 5
  }
}
```

---

### 3. Get User by ID
Retrieve a specific user by their ID.

**Endpoint:** `GET /user-management/users/:id`  
**Access:** Admin, Manager (any user), Staff (self only)

**Example Request:**
```http
GET /user-management/users/1
```

**Response:**
```json
{
  "success": true,
  "data": {
    "id": 1,
    "email": "john@example.com",
    "first_name": "John",
    "last_name": "Doe",
    "contact_number": "1234567890",
    "nic": "123456789V",
    "role": "staff",
    "status": "ACTIVE",
    "admin_active": true,
    "createdAt": "2026-01-01T00:00:00.000Z"
  }
}
```

---

### 4. Create User
Create a new user account.

**Endpoint:** `POST /user-management/users`  
**Access:** Admin, Manager

**Request Body:**
```json
{
  "email": "newuser@example.com",
  "password": "SecurePassword123",
  "firstName": "Jane",
  "lastName": "Smith",
  "contactNumber": "9876543210",
  "nic": "987654321V",
  "role": "staff"
}
```

**Validation Rules:**
- Managers cannot create admin users
- Email must be unique
- All required fields: email, password, firstName, lastName, contactNumber

**Response:**
```json
{
  "success": true,
  "message": "User created successfully",
  "data": {
    "email": "newuser@example.com",
    "role": "staff"
  }
}
```

---

### 5. Update User
Update user details.

**Endpoint:** `PUT /user-management/users/:id`  
**Access:** 
- Admin: Can update any user
- Manager: Can update non-admin users
- Staff: Can update own profile only

**Request Body:**
```json
{
  "first_name": "Jane Updated",
  "last_name": "Smith Updated",
  "contact_number": "1111111111",
  "nic": "111111111V"
}
```

**Note:** Password, role, admin_active, and status cannot be updated through this endpoint.

**Response:**
```json
{
  "success": true,
  "message": "User updated successfully",
  "data": {
    "id": 1,
    "email": "jane@example.com",
    "first_name": "Jane Updated",
    "last_name": "Smith Updated"
  }
}
```

---

### 6. Update User Role
Change a user's role.

**Endpoint:** `PATCH /user-management/users/:id/role`  
**Access:** Admin only (Superadmin for admin role changes)

**Request Body:**
```json
{
  "role": "manager"
}
```

**Valid Roles:**
- user
- staff
- manager
- admin
- superadmin

**Response:**
```json
{
  "success": true,
  "message": "User role updated successfully",
  "data": {
    "id": 1,
    "role": "manager"
  }
}
```

---

### 7. Update User Status
Change a user's status.

**Endpoint:** `PATCH /user-management/users/:id/status`  
**Access:** Admin only

**Method 1 - Body:**
```json
{
  "status": "ACTIVE"
}
```

**Method 2 - URL Parameter:**
```http
PATCH /user-management/users/1/status/INACTIVE
```

**Valid Statuses:**
- ACTIVE
- INACTIVE
- PENDING
- SUSPENDED
- DELETED

**Response:**
```json
{
  "success": true,
  "message": "User status updated successfully",
  "data": {
    "id": 1,
    "status": "ACTIVE"
  }
}
```

---

### 8. Activate User
Activate a deactivated user account.

**Endpoint:** `PATCH /user-management/users/:id/activate`  
**Access:** Admin, Manager

**Response:**
```json
{
  "success": true,
  "message": "User activated successfully",
  "data": {
    "id": 1,
    "admin_active": true,
    "status": "ACTIVE"
  }
}
```

**Restrictions:**
- Managers cannot activate/deactivate admin users

---

### 9. Deactivate User
Deactivate a user account (prevents login).

**Endpoint:** `PATCH /user-management/users/:id/deactivate`  
**Access:** Admin, Manager

**Response:**
```json
{
  "success": true,
  "message": "User deactivated successfully",
  "data": {
    "id": 1,
    "admin_active": false,
    "status": "INACTIVE"
  }
}
```

**Restrictions:**
- Cannot deactivate own account
- Managers cannot deactivate admin users

---

### 10. Soft Delete User
Mark user as deleted (soft delete with paranoid mode).

**Endpoint:** `DELETE /user-management/users/:id`  
**Access:** Admin only

**Response:**
```json
{
  "success": true,
  "message": "User soft-deleted successfully"
}
```

**Restrictions:**
- Cannot delete own account
- Only superadmin can delete admin accounts

---

### 11. Permanently Delete User
Permanently remove user from database.

**Endpoint:** `DELETE /user-management/users/:id/permanent`  
**Access:** Superadmin only

**Response:**
```json
{
  "success": true,
  "message": "User permanently deleted"
}
```

**Warning:** This action is irreversible!

**Restrictions:**
- Cannot delete own account

---

### 12. Bulk Update Status
Update status for multiple users at once.

**Endpoint:** `POST /user-management/users/bulk/status`  
**Access:** Admin only

**Request Body:**
```json
{
  "userIds": [1, 2, 3, 4],
  "status": "INACTIVE"
}
```

**Response:**
```json
{
  "success": true,
  "message": "4 users updated",
  "count": 4
}
```

**Restrictions:**
- Cannot include own account in bulk operations

---

## Error Responses

### 401 Unauthorized
```json
{
  "success": false,
  "message": "Authentication required",
  "traceId": "abc123"
}
```

### 403 Forbidden
```json
{
  "success": false,
  "message": "Access denied. Required role: admin or manager",
  "traceId": "abc123"
}
```

### 404 Not Found
```json
{
  "success": false,
  "message": "User not found"
}
```

### 400 Bad Request
```json
{
  "success": false,
  "message": "Invalid parameters"
}
```

### 500 Internal Server Error
```json
{
  "success": false,
  "message": "Internal Server Error",
  "traceId": "abc123"
}
```

---

## Testing with cURL

### Login (to get token)
```bash
# Using auth/login endpoint
curl -X POST http://localhost:3000/auth/login \
  -H "Content-Type: application/json" \
  -d '{
    "email": "admin@ims.com",
    "password": "123"
  }'
```

### Get All Users
```bash
curl -X GET http://localhost:3000/user-management/users \
  -H "Authorization: Bearer YOUR_TOKEN_HERE"
```

### Create User
```bash
curl -X POST http://localhost:3000/user-management/users \
  -H "Authorization: Bearer YOUR_TOKEN_HERE" \
  -H "Content-Type: application/json" \
  -d '{
    "email": "test@example.com",
    "password": "password123",
    "firstName": "Test",
    "lastName": "User",
    "contactNumber": "1234567890",
    "role": "staff"
  }'
```

### Deactivate User
```bash
curl -X PATCH http://localhost:3000/user-management/users/5/deactivate \
  -H "Authorization: Bearer YOUR_TOKEN_HERE"
```

### Update User Role
```bash
curl -X PATCH http://localhost:3000/user-management/users/5/role \
  -H "Authorization: Bearer YOUR_TOKEN_HERE" \
  -H "Content-Type: application/json" \
  -d '{
    "role": "manager"
  }'
```

---

## Testing with Postman

1. **Setup Environment:**
   - Create variable `baseUrl` = `http://localhost:3000`
   - Create variable `token` = (will be set after login)

2. **Login Request:**
   - POST `{{baseUrl}}/auth/login`
   - Save token from response to environment variable

3. **Add Authorization Header:**
   - In Postman, go to Authorization tab
   - Select "Bearer Token"
   - Use `{{token}}`

4. **Import Collection:**
   - Save this documentation as reference
   - Create requests for each endpoint

---

## Role Permission Matrix

| Endpoint | Superadmin | Admin | Manager | Staff | User |
|----------|------------|-------|---------|-------|------|
| Get Stats | ✅ | ✅ | ✅ | ❌ | ❌ |
| List Users | ✅ | ✅ | ✅ | ❌ | ❌ |
| Get User | ✅ | ✅ | ✅ | Self only | ❌ |
| Create User | ✅ | ✅ | ✅* | ❌ | ❌ |
| Update User | ✅ | ✅ | Non-admins | Self only | ❌ |
| Update Role | ✅ | ✅ | ❌ | ❌ | ❌ |
| Update Status | ✅ | ✅ | ❌ | ❌ | ❌ |
| Activate | ✅ | ✅ | ✅* | ❌ | ❌ |
| Deactivate | ✅ | ✅ | ✅* | ❌ | ❌ |
| Soft Delete | ✅ | ✅ | ❌ | ❌ | ❌ |
| Hard Delete | ✅ | ❌ | ❌ | ❌ | ❌ |
| Bulk Operations | ✅ | ✅ | ❌ | ❌ | ❌ |

*Managers cannot perform operations on admin users

---

## Notes

1. **Token Expiration:** Tokens expire after 3 days (259200 seconds)
2. **Password Hashing:** All passwords are hashed using bcrypt with 10 rounds
3. **Soft Deletes:** Paranoid mode is enabled, deleted users have `deletedAt` timestamp
4. **Audit Trail:** All operations track `createdBy`, `updatedBy`, `deletedBy`
5. **Account Deactivation:** Users with `admin_active=false` cannot login
6. **Search:** Search is case-insensitive and searches across name, email, and contact fields

---

## Changelog

**Version 1.0.0 - January 14, 2026**
- Initial release of User Management API
- Role-based access control implementation
- Complete CRUD operations with permission checks
- Bulk operations support
- Comprehensive error handling with trace IDs

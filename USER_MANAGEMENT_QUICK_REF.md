# 🚀 User Management Quick Reference

## 📍 Login Endpoint
```
POST http://localhost:3000/auth/login
```
**Body:**
```json
{ "email": "admin@ims.com", "password": "123" }
```

---

## 🎯 User Management Endpoints

All endpoints require: `Authorization: Bearer YOUR_TOKEN`

### 📊 Get Stats
```
GET /user-management/stats
```
**Access:** Admin, Manager

### 👥 List Users
```
GET /user-management/users?page=1&limit=20&search=john&role=staff
```
**Access:** Admin, Manager

### 👤 Get User
```
GET /user-management/users/:id
```
**Access:** Admin, Manager, Self

### ➕ Create User
```
POST /user-management/users
Body: { email, password, firstName, lastName, contactNumber, role }
```
**Access:** Admin, Manager

### ✏️ Update User
```
PUT /user-management/users/:id
Body: { first_name, last_name, contact_number }
```
**Access:** Admin, Manager (non-admins), Self

### 🎭 Change Role
```
PATCH /user-management/users/:id/role
Body: { role: "manager" }
```
**Access:** Admin only

### ✅ Activate
```
PATCH /user-management/users/:id/activate
```
**Access:** Admin, Manager

### ❌ Deactivate
```
PATCH /user-management/users/:id/deactivate
```
**Access:** Admin, Manager

### 🗑️ Delete
```
DELETE /user-management/users/:id          (soft delete)
DELETE /user-management/users/:id/permanent (hard delete - superadmin only)
```
**Access:** Admin, Superadmin

---

## 👨‍💼 Role Permissions

| Role | Create | View | Update | Activate | Delete |
|------|--------|------|--------|----------|--------|
| **Superadmin** | ✅ All | ✅ All | ✅ All | ✅ All | ✅ All |
| **Admin** | ✅ All | ✅ All | ✅ All | ✅ Non-admin | ✅ Non-admin |
| **Manager** | ✅ Non-admin | ✅ All | ✅ Non-admin | ✅ Non-admin | ❌ |
| **Staff** | ❌ | Self only | Self only | ❌ | ❌ |

---

## 🔐 Default Accounts

| Email | Password | Role |
|-------|----------|------|
| admin@ims.com | 123 | admin |
| manager@ims.com | 123 | manager |
| staff@ims.com | 123 | staff |

---

## 🛠️ Testing with cURL

```bash
# 1. Login
TOKEN=$(curl -s -X POST http://localhost:3000/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"admin@ims.com","password":"123"}' \
  | jq -r '.token')

# 2. List users
curl -X GET http://localhost:3000/user-management/users \
  -H "Authorization: Bearer $TOKEN"

# 3. Create user
curl -X POST http://localhost:3000/user-management/users \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "email":"test@test.com",
    "password":"pass123",
    "firstName":"Test",
    "lastName":"User",
    "contactNumber":"1234567890",
    "role":"staff"
  }'

# 4. Deactivate user (replace 5 with actual user ID)
curl -X PATCH http://localhost:3000/user-management/users/5/deactivate \
  -H "Authorization: Bearer $TOKEN"
```

---

## ⚠️ Common Errors

| Code | Error | Solution |
|------|-------|----------|
| 401 | No token provided | Add Authorization header |
| 401 | Invalid token | Login again to get new token |
| 403 | Access denied | Need higher role (admin/manager) |
| 404 | User not found | Check user ID exists |
| 400 | Missing fields | Include all required fields |

---

## 📋 Files Created

✅ `src/middlewares/role.middleware.js` - Auth & RBAC  
✅ `src/controllers/user-management.controller.js` - Business logic  
✅ `src/routes/user-management.router.js` - API routes  
✅ `src/repositories/user.repository.js` - Enhanced (modified)  
✅ `src/app.js` - Registered route (modified)  
✅ `src/routes/user.router.js` - Enabled login (modified)  

---

## 🎉 Ready to Use!

Server is running on: **http://localhost:3000**

Your buttons should now work with these endpoints! 🚀

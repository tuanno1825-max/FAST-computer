# Bộ 18 sơ đồ UML & Thiết kế hệ thống — FAST Computer (SME)

Tất cả sơ đồ được vẽ bằng **draw.io** (thuần đen – trắng, chuẩn học thuật theo giáo trình *Phân tích thiết kế hệ thống thông tin*). Thầy/cô có thể xem trực tiếp ảnh `.png` ngay trên GitHub hoặc tải file `.drawio` về mở bằng ứng dụng draw.io / [app.diagrams.net](https://app.diagrams.net).

## Chương 1 — Sơ đồ tổ chức
### Hình 1.1. Sơ đồ tổ chức bộ máy cửa hàng FAST Computer
- File gốc: [`01_so_do_to_chuc.drawio`](./01_so_do_to_chuc.drawio)

![Sơ đồ tổ chức](./01_so_do_to_chuc.png)

---

## Chương 2 — Biểu đồ Use Case (Tổng quát & Phân rã)
### Hình 2.1. Biểu đồ Use Case tổng quát
- File gốc: [`01_use_case_tong_quat.drawio`](./01_use_case_tong_quat.drawio)

![Use Case tổng quát](./01_use_case_tong_quat.png)

### Hình 2.2. Phân rã Use Case — Quản lý danh mục
- File gốc: [`08_uc_phan_ra_danh_muc.drawio`](./08_uc_phan_ra_danh_muc.drawio)

![Phân rã UC Danh mục](./08_uc_phan_ra_danh_muc.png)

### Hình 2.3. Phân rã Use Case — Quản lý mua & nhập hàng
- File gốc: [`09_uc_phan_ra_mua_nhap.drawio`](./09_uc_phan_ra_mua_nhap.drawio)

![Phân rã UC Mua & nhập hàng](./09_uc_phan_ra_mua_nhap.png)

### Hình 2.4. Phân rã Use Case — Quản lý bán hàng
- File gốc: [`10_uc_phan_ra_ban_hang.drawio`](./10_uc_phan_ra_ban_hang.drawio)

![Phân rã UC Bán hàng](./10_uc_phan_ra_ban_hang.png)

### Hình 2.5. Phân rã Use Case — Báo cáo & thống kê
- File gốc: [`11_uc_phan_ra_bao_cao.drawio`](./11_uc_phan_ra_bao_cao.drawio)

![Phân rã UC Báo cáo & thống kê](./11_uc_phan_ra_bao_cao.png)

---

## Chương 2 — Biểu đồ Hoạt động (Activity Diagram)
### Hình 2.6. Quy trình Mua hàng
- File gốc: [`02_activity_mua_hang.drawio`](./02_activity_mua_hang.drawio)

![Activity Mua hàng](./02_activity_mua_hang.png)

### Hình 2.7. Quy trình Nhập kho
- File gốc: [`03_activity_nhap_kho.drawio`](./03_activity_nhap_kho.drawio)

![Activity Nhập kho](./03_activity_nhap_kho.png)

### Hình 2.8. Quy trình Bán hàng
- File gốc: [`04_activity_ban_hang.drawio`](./04_activity_ban_hang.drawio)

![Activity Bán hàng](./04_activity_ban_hang.png)

### Hình 2.9. Quy trình Xuất kho
- File gốc: [`05_activity_xuat_kho.drawio`](./05_activity_xuat_kho.drawio)

![Activity Xuất kho](./05_activity_xuat_kho.png)

### Hình 2.10. Quy trình Thanh toán & Thu / Chi
- File gốc: [`06_activity_thanh_toan.drawio`](./06_activity_thanh_toan.drawio)

![Activity Thanh toán](./06_activity_thanh_toan.png)

---

## Chương 2 — Biểu đồ Lớp & Biểu đồ Tuần tự (UML)
### Hình 2.11. Biểu đồ lớp phân tích đầy đủ (16 lớp)
- File gốc: [`12_class_diagram_16.drawio`](./12_class_diagram_16.drawio)

![Biểu đồ lớp 16 lớp](./12_class_diagram_16.png)

### Hình 2.12. Biểu đồ tuần tự — Đăng nhập (UC01)
- File gốc: [`13_seq_dang_nhap.drawio`](./13_seq_dang_nhap.drawio)

![Sequence Đăng nhập](./13_seq_dang_nhap.png)

### Hình 2.13. Biểu đồ tuần tự — Lập & xác nhận nhập kho (UC10 / UC12)
- File gốc: [`14_seq_nhap_kho.drawio`](./14_seq_nhap_kho.drawio)

![Sequence Nhập kho](./14_seq_nhap_kho.png)

### Hình 2.14. Biểu đồ tuần tự — Lập hóa đơn bán hàng (UC13)
- File gốc: [`15_seq_ban_hang.drawio`](./15_seq_ban_hang.drawio)

![Sequence Bán hàng](./15_seq_ban_hang.png)

### Hình 2.15. Biểu đồ tuần tự — Chuyển kệ theo số lượng & chọn Serial (UC21)
- File gốc: [`16_seq_chuyen_ke_sn.drawio`](./16_seq_chuyen_ke_sn.drawio)

![Sequence Chuyển kệ S/N](./16_seq_chuyen_ke_sn.png)

---

## Chương 3 — Thiết kế hệ thống & Cơ sở dữ liệu
### Hình 3.1. Kiến trúc hệ thống 3 lớp
- File gốc: [`06_kien_truc_he_thong.drawio`](./06_kien_truc_he_thong.drawio)

![Kiến trúc hệ thống](./06_kien_truc_he_thong.png)

### Hình 3.2. Sơ đồ ERD 16 bảng (chuẩn Crow's Foot)
- File gốc: [`07_erd_16_bang_uml.drawio`](./07_erd_16_bang_uml.drawio)

![ERD 16 bảng](./07_erd_16_bang_uml.png)

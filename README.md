# Ads Commander Chrome Extension

Chrome Extension nội bộ để:

- kết nối trực tiếp Meta Graph API bằng `access token`
- theo dõi spend, purchases, CPA, ROAS theo `ad set`
- lọc dữ liệu theo preset ngày hoặc khoảng ngày tùy chỉnh
- nhìn tổng quát campaign đang tiêu tiền mạnh
- cảnh báo ad set rủi ro
- tự động pause ad set khi CPA purchase vượt rule
- gửi cảnh báo và báo cáo tổng quan lên Telegram
- xuất báo cáo JSON nhanh từ dashboard

## Cài vào Chrome

1. Giải nén thư mục extension
2. Mở Chrome và vào `chrome://extensions`
3. Bật `Developer mode`
4. Chọn `Load unpacked`
5. Trỏ tới thư mục `chrome-extension`

## Thiết lập

1. Bấm icon extension
2. Chọn `Mở dashboard đầy đủ`
3. Trong dashboard, bấm `Thiết lập`
4. Nhập:
   - `Access token`
   - `Ad account ID`
   - `Graph API version`
   - `Khung báo cáo`
   - `Từ ngày / Đến ngày` nếu dùng chế độ tùy chỉnh
   - `CPA threshold`
   - `Spend threshold`
   - `Telegram bot token`
   - `Telegram chat ID`
5. Bấm `Lưu cấu hình`
6. Quay lại trang `Tổng quan`
7. Bấm `Làm mới`

## Kết nối bằng token

Trang `Thiết lập` dùng kiểu đơn giản:

- `Access token`
- `Ad account ID`

Bạn không cần App ID nữa.

## Bố cục mới

- `Tổng quan`: chỉ tập trung vào số liệu, bảng biểu, bộ lọc và log
- `Thiết lập`: chứa toàn bộ kết nối Meta API, rule, Telegram và chỉ số mặc định

## Lọc theo ngày

Extension hỗ trợ:

- `Hôm nay`
- `Hôm qua`
- `3 ngày gần nhất`
- `7 ngày gần nhất`
- `Tùy chỉnh ngày`

Nếu chọn `Tùy chỉnh ngày`, bạn nhập:

- `Từ ngày`
- `Đến ngày`

Extension sẽ gửi `time_range` tương ứng sang Meta Graph API.

## Dữ liệu dùng để theo dõi

Extension gọi Meta Graph API ở level `adset` với các trường:

- `campaign_name`
- `adset_id`
- `adset_name`
- `spend`
- `impressions`
- `clicks`
- `ctr`
- `cpc`
- `cpm`
- `actions`
- `action_values`

## Logic cảnh báo

1. Nếu `spend < spendThreshold` thì bỏ qua
2. Nếu `spend >= spendThreshold` và `purchase = 0` thì vào vùng rủi ro
3. Nếu `CPA purchase > cpaThreshold` thì vào vùng rủi ro
4. Nếu bật `autoPause` thì extension gọi API để pause ad set

## Telegram

Extension có 2 kiểu gửi Telegram:

1. `Gửi alert lên Telegram`
- gửi khi ad set rơi vào vùng rủi ro

2. `Gửi báo cáo tổng quan sau mỗi sync`
- gửi spend, purchase, CPA, ROAS và top ad set rủi ro

Ngoài ra có nút:

- `Gửi báo cáo Telegram`

để bạn thử gửi thủ công ngay trên dashboard.

## Lưu ý thực tế

- Extension chạy theo lịch bằng `chrome.alarms`, nên Chrome cần đang mở
- Lịch đồng bộ được cố định mỗi `5 phút`, không cần cấu hình riêng
- Access token phải có quyền đọc insight và cập nhật ad set
- Đây là extension nội bộ, phù hợp cho vận hành cá nhân hoặc team nhỏ
